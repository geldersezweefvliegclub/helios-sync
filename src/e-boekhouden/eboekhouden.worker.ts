import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { HeliosFactuurEvent, HeliosMqttEvent, MQTT_FACTUUR, MQTT_LEDEN } from '../mqtt/mqtt.events';
import { LidRecord } from '../helios/helios.leden';
import { LoginService } from '../helios/apiservice/login.service';
import { LedenService } from '../helios/apiservice/leden.service';
import { FacturenService } from '../helios/apiservice/facturen.service';
import { EboekhoudenApiService, EbInvoice, EbInvoiceItem, EbMemberBody } from './eboekhouden-api.service';
import { FactuurBericht } from '../mqtt/mqtt.types';
import { ErrorMailService } from '../common/error-mail.service';

interface HeliosLidExtended extends LidRecord {
  ADRES?: string;
  POSTCODE?: string;
  WOONPLAATS?: string;
  TELEFOON?: string;
}

const CRON_EXPRESSION = process.env.CRON_EB_BULKSYNC || '0 3 * * *';
const CRON_TIMEZONE = process.env.CRON_TIMEZONE || 'Europe/Amsterdam';

// directory voor de factuur logfiles (factuur-<jaar>.log), bestaat de directory niet dan wordt er niet gelogd
const FACTUUR_LOG_DIR = 'eboekhouden.log';

// instellingen voor facturen in e-Boekhouden
const BETAALTERMIJN = Number(process.env.EB_BETAALTERMIJN || 14);                               // dagen
const SJABLOON_CONTRIBUTIE = process.env.EB_SJABLOON_CONTRIBUTIE || 'Factuur Lidmaatschap';     // oper_facturen
const SJABLOON_DDWV = process.env.EB_SJABLOON_DDWV || 'Factuur Lid';                            // oper_transacties
const TEGENREKENING_CONTRIBUTIE = process.env.EB_TEGENREKENING_CONTRIBUTIE || '1800';           // grootboek contributie

@Injectable()
export class EboekhoudenWorker {
  private readonly logger = new Logger(EboekhoudenWorker.name);

  // facturen worden één voor één verwerkt, anders kan een dubbel bericht door de duplicaat check glippen
  // (beide berichten zoeken voordat één van beide de factuur aangemaakt heeft)
  private factuurWachtrij: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: EboekhoudenApiService,
    private readonly config: ConfigService,
    private readonly errorMail: ErrorMailService,
    private readonly loginService: LoginService,
    private readonly ledenService: LedenService,
    private readonly facturenService: FacturenService,
  ) {
    this.logger.log(`${EboekhoudenWorker.name}: Cron expressie: ${CRON_EXPRESSION} (${CRON_TIMEZONE})`);
  }

  // ---------------------------------------------------------------------------
  // MQTT event: individual lid sync
  // ---------------------------------------------------------------------------

  @OnEvent(MQTT_LEDEN, { async: true })
  async onSyncLid(event: HeliosMqttEvent): Promise<void> {
    const lid = event.resultaat as unknown as HeliosLidExtended | null;
    if (!lid) return;

    if (!lid.LIDNR) {
      this.logger.verbose(`Lid ${lid.ID} (${lid.NAAM}) heeft geen LIDNR, overslaan`);
      return;
    }

    try {
      if (lid.VERWIJDERD) {
        await this.deleteLid(lid);
      } else {
        await this.syncLid(lid);
      }
    } catch (err) {
      this.logger.error(`eBoekhouden sync mislukt voor ${lid.NAAM} (LIDNR=${lid.LIDNR}): ${err}`);
      await this.errorMail.sendSyncError(
        `eBoekhouden sync mislukt voor ${lid.NAAM} (LIDNR=${lid.LIDNR})`,
        err,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // MQTT event: factuur_upload van Helios.js (gezc/helios/factuur)
  // ---------------------------------------------------------------------------

  // TODO test: toont het ontvangen factuurbericht op de console, wordt vervangen door de upload naar e-Boekhouden
  @OnEvent(MQTT_FACTUUR, { async: true })
  async onFactuur(event: HeliosFactuurEvent): Promise<void> {
    const tekst = `Factuur ontvangen (${event.table}):\n${JSON.stringify(event.bericht, null, 2)}`;
    console.log(tekst);
    await this.logFactuur(tekst);

    const omschrijving = `factuur ${event.bericht.FACTUUR_ID ?? event.bericht.OMSCHRIJVING} voor ${event.bericht.NAAM} (LIDNR=${event.bericht.LIDNR})`;
    const verwerk = async (): Promise<void> => {
      let invoice: EbInvoice;
      try {
        invoice = await this.factuur2eBoekhouden(event.table, event.bericht);
        this.logger.log(`e-Boekhouden ${omschrijving}: ${invoice.invoiceNumber} (id ${invoice.id}, totaal ${invoice.totalAmount})`);
      } catch (err) {
        this.logger.error(`e-Boekhouden ${omschrijving} mislukt: ${err}`);
        await this.errorMail.sendSyncError(`e-Boekhouden ${omschrijving} mislukt`, err);
        return;
      }

      // ook bij een al bestaande factuur (duplicaat), dan wordt een eerder mislukte opslag alsnog gedaan
      try {
        await this.factuurNummer2Helios(event.table, event.bericht, invoice.invoiceNumber);
      } catch (err) {
        this.logger.error(`Factuurnummer ${invoice.invoiceNumber} van ${omschrijving} opslaan in Helios mislukt: ${err}`);
        await this.errorMail.sendSyncError(`Factuurnummer ${invoice.invoiceNumber} van ${omschrijving} opslaan in Helios mislukt`, err);
      }
    };
    this.factuurWachtrij = this.factuurWachtrij.then(verwerk);
    await this.factuurWachtrij;
  }

  // slaat het factuurnummer van e-Boekhouden op in Helios: bij contributie in FACTUUR_NUMMER van de factuur, bij DDWV
  // in EXT_REF van iedere transactie op de factuur
  private async factuurNummer2Helios(table: string, bericht: FactuurBericht, factuurNummer: string): Promise<void> {
    await this.loginService.zorgVoorSessie();

    if (table === 'oper_facturen') {
      if (!bericht.FACTUUR_GUID) throw new Error('Factuurbericht heeft geen FACTUUR_GUID (Helios.js te oud?)');
      await this.facturenService.saveFactuurNummer(bericht.FACTUUR_GUID, factuurNummer);
      return;
    }

    const guids = bericht.REGELS.map((r) => r.TRANSACTIE_GUID).filter((g): g is string => !!g);
    if (guids.length !== bericht.REGELS.length) throw new Error('Niet alle factuurregels hebben een TRANSACTIE_GUID (Helios.js te oud?)');
    for (const guid of guids) {
      await this.facturenService.saveTransactieExtRef(guid, factuurNummer);
    }
  }

  // unieke referentie van een factuur uit Helios, max 50 tekens (e-Boekhouden). Wordt gebruikt voor de duplicaat check:
  //  - contributie: het ID van de factuur in oper_facturen
  //  - DDWV: het laagste transactie ID; een transactie wordt maar op één factuur gezet, dus dat is uniek per factuur
  private factuurReferentie(ddwv: boolean, bericht: FactuurBericht): string {
    if (!ddwv) {
      if (bericht.FACTUUR_ID == null) throw new Error('Contributiefactuur heeft geen FACTUUR_ID');
      return `Helios factuur ${bericht.FACTUUR_ID}`;
    }

    const ids = bericht.REGELS.map((r) => r.TRANSACTIE_ID).filter((id): id is number => id != null);
    if (!ids.length) throw new Error('DDWV factuur heeft geen TRANSACTIE_ID in de regels');
    return `Helios transactie ${Math.min(...ids)}`;
  }

  // maakt de factuur aan in e-Boekhouden en geeft de aangemaakte factuur van e-Boekhouden terug:
  //  - relatie: de relatiecode in e-Boekhouden is het LIDNR
  //  - oper_facturen (contributie): sjabloon SJABLOON_CONTRIBUTIE, grootboek TEGENREKENING_CONTRIBUTIE, regelcode CODE
  //  - oper_transacties (DDWV): sjabloon SJABLOON_DDWV, grootboek CODE (EXT_REF van het transactietype), regelcode TRANSACTIE_ID
  //  - geen btw, niet per e-mail versturen en niet in de boekhouding plaatsen
  //  - bestaat de factuur al (zelfde referentie, zie factuurReferentie) dan wordt de bestaande teruggegeven
  private async factuur2eBoekhouden(table: string, bericht: FactuurBericht): Promise<EbInvoice> {
    if (!bericht.LIDNR) throw new Error(`Lid ${bericht.LID_ID} (${bericht.NAAM}) heeft geen LIDNR`);
    if (!bericht.REGELS?.length) throw new Error('Factuur heeft geen regels');

    const ddwv = table === 'oper_transacties';
    if (!ddwv && table !== 'oper_facturen') throw new Error(`Onbekende tabel voor factuur: ${table}`);

    const relatie = await this.api.findRelationByCode(bericht.LIDNR);
    if (!relatie) throw new Error(`Relatie ${bericht.LIDNR} niet gevonden in e-Boekhouden`);

    // duplicaat check: bestaat er bij deze relatie al een factuur met dezelfde referentie, dan die teruggeven
    const referentie = this.factuurReferentie(ddwv, bericht);
    const bestaand = (await this.api.getInvoicesOfRelation(relatie.id)).find((f) => f.reference === referentie);
    if (bestaand) {
      this.logger.warn(`Factuur '${referentie}' bestaat al in e-Boekhouden (${bestaand.invoiceNumber}), niet opnieuw aangemaakt`);
      return this.api.getInvoice(bestaand.id);
    }

    const sjabloonNaam = ddwv ? SJABLOON_DDWV : SJABLOON_CONTRIBUTIE;
    const sjabloon = await this.api.findInvoiceTemplateByName(sjabloonNaam);
    if (!sjabloon) throw new Error(`Factuursjabloon '${sjabloonNaam}' niet gevonden in e-Boekhouden`);

    // grootboekrekeningen opzoeken, iedere code maar één keer
    const ledgerIds = new Map<string, number>();
    const items: EbInvoiceItem[] = [];
    for (const regel of bericht.REGELS) {
      const ledgerCode = ddwv ? regel.CODE : TEGENREKENING_CONTRIBUTIE;
      if (!ledgerCode) throw new Error(`Factuurregel '${regel.OMSCHRIJVING}' heeft geen grootboekrekening (CODE / EXT_REF)`);

      if (!ledgerIds.has(ledgerCode)) {
        const ledger = await this.api.findLedgerByCode(ledgerCode);
        if (!ledger) throw new Error(`Grootboekrekening ${ledgerCode} niet gevonden in e-Boekhouden`);
        ledgerIds.set(ledgerCode, ledger.id);
      }

      const code = ddwv ? regel.TRANSACTIE_ID?.toString() : regel.CODE;
      items.push({
        quantity: regel.AANTAL,
        code: code ?? undefined,
        description: regel.OMSCHRIJVING ?? bericht.OMSCHRIJVING ?? '',
        pricePerUnit: regel.BEDRAG_PER_EENHEID,
        vatCode: 'GEEN',
        ledgerId: ledgerIds.get(ledgerCode)!,
      });
    }

    const created = await this.api.createInvoice({
      relationId: relatie.id,
      date: bericht.DATUM,
      termOfPayment: BETAALTERMIJN,
      inExVat: 'EX',
      templateId: sjabloon.id,
      reference: referentie,
      text: bericht.OMSCHRIJVING ?? undefined,
      items,
    });

    // de volledige factuur ophalen, met o.a. totalen en de link naar de pdf
    return this.api.getInvoice(created.id);
  }

  // schrijft het factuurbericht met tijdstempel in FACTUUR_LOG_DIR/factuur-<jaar>.log. Zonder de directory
  // wordt het overgeslagen (met een waarschuwing); een schrijffout wordt gelogd maar stopt de verwerking van de
  // factuur niet
  private async logFactuur(tekst: string): Promise<void> {
    if (!fs.existsSync(FACTUUR_LOG_DIR)) {
      this.logger.warn(`Directory ${path.resolve(FACTUUR_LOG_DIR)} bestaat niet, factuur wordt niet in de factuur log geschreven`);
      return;
    }

    const nu = new Date();
    const bestand = path.join(FACTUUR_LOG_DIR, `factuur-${nu.getFullYear()}.log`);
    try {
      await fs.promises.appendFile(bestand, `${nu.toISOString()} ${tekst}\n\n`, { encoding: 'utf8' });
    } catch (err) {
      this.logger.error(`Factuur log ${bestand} schrijven mislukt: ${err}`);
    }
  }

  @Cron(CRON_EXPRESSION, { timeZone: CRON_TIMEZONE })
  async runBulkSync(): Promise<void> {
    if (!this.config.get<string>('EB_ACCESS_TOKEN')) {
      this.logger.warn('EB_ACCESS_TOKEN not set, eBoekhouden bulk sync overgeslagen');
      return;
    }
    this.logger.log('Start eBoekhouden bulk sync van alle Helios leden');

    let leden: HeliosLidExtended[];
    try {
      await this.loginService.zorgVoorSessie();
      const actief = (await this.ledenService.getLeden(false)) as HeliosLidExtended[];
      const verwijderd = (await this.ledenService.getLeden(true)) as HeliosLidExtended[];

      const actiefLidnrs = new Set(actief.map((l) => l.LIDNR).filter(Boolean));     // lijst met LIDNRS
      leden = actief.concat(verwijderd.filter((l) => !actiefLidnrs.has(l.LIDNR)));  // verwijderd mag alleen toegevoegd worden als LIDNR niet in actief voorkomt
    } catch (err) {
      this.logger.error(`Ophalen Helios leden mislukt: ${err}`);
      await this.errorMail.sendSyncError('eBoekhouden bulk sync: ophalen Helios leden mislukt', err);
      return;
    }

    const toSync = leden.filter((l) => !!l.LIDNR);
    this.logger.verbose(`${leden.length} leden opgehaald, ${toSync.length} met LIDNR`);

    let ok = 0;
    let failed = 0;

    for (const lid of toSync) {
      try {
        if (lid.VERWIJDERD) {
          await this.deleteLid(lid)
        } else {
          await this.syncLid(lid);
        }

        ok++;
      } catch (err) {
        failed++;
        this.logger.error(`Bulk sync mislukt voor ${lid.NAAM} (LIDNR=${lid.LIDNR}): ${err}`);
        await this.errorMail.sendSyncError(
          `eBoekhouden bulk sync mislukt voor ${lid.NAAM} (LIDNR=${lid.LIDNR})`,
          err,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }

    this.logger.log(`eBoekhouden bulk sync gereed: ${ok} ok, ${failed} mislukt`);
  }

  // ---------------------------------------------------------------------------
  // Core sync logic
  // ---------------------------------------------------------------------------

  private async syncLid(lid: HeliosLidExtended): Promise<void> {
    const body = this.buildMemberBody(lid);

    const existing = await this.api.findMemberByNumber(lid.LIDNR!);

    if (existing) {
      const current = await this.api.getMember(existing.id);
      if (this.needsUpdate(current, body)) {
        this.logger.log(`Update eBoekhouden lid ${lid.LIDNR} (${lid.NAAM})`);
        await this.api.updateMember(existing.id, body);
      } else {
        this.logger.debug(`Geen wijzigingen voor ${lid.LIDNR} (${lid.NAAM})`);
      }
    } else {
      this.logger.log(`Aanmaken eBoekhouden lid ${lid.LIDNR} (${lid.NAAM})`);
      await this.api.createMember(body);
    }
  }

  private async deleteLid(lid: HeliosLidExtended): Promise<void> {
    const existing = await this.api.findMemberByNumber(lid.LIDNR!);

    if (!existing) {
      this.logger.debug(`Lid ${lid.LIDNR} (${lid.NAAM}) niet gevonden in eBoekhouden, overslaan`);
      return;
    }

    const deletedName = `ZZ ${lid.NAAM} (verwijderd)`;

    if (existing.name === deletedName) {
      this.logger.debug(`Lid ${lid.LIDNR} al gemarkeerd als verwijderd`);
      return;
    }

    this.logger.log(`Markeer eBoekhouden lid ${lid.LIDNR} (${lid.NAAM}) als verwijderd`);
    await this.api.updateMember(existing.id, { name: deletedName });
  }

  private buildMemberBody(lid: HeliosLidExtended): EbMemberBody {
    return {
      memberNumber: lid.LIDNR,
      name: lid.NAAM,
      salutation: lid.VOORNAAM ?? undefined,
      address: lid.ADRES ?? undefined,
      postalCode: lid.POSTCODE ?? undefined,
      city: lid.WOONPLAATS ?? undefined,
      phoneNumber: lid.TELEFOON ?? undefined,
      mobilePhoneNumber: lid.MOBIEL ?? undefined,
      emailAddress: lid.EMAIL ?? undefined,
      freeText1: String(lid.ID),
    };
  }

  private needsUpdate(
    current: import('./eboekhouden-api.service').EbMember,
    body: EbMemberBody,
  ): boolean {
    return (
      current.name !== body.name ||
      (current.salutation ?? '') !== (body.salutation ?? '') ||
      (current.address ?? '') !== (body.address ?? '') ||
      (current.postalCode ?? '') !== (body.postalCode ?? '') ||
      (current.city ?? '') !== (body.city ?? '') ||
      (current.phoneNumber ?? '') !== (body.phoneNumber ?? '') ||
      (current.mobilePhoneNumber ?? '') !== (body.mobilePhoneNumber ?? '') ||
      (current.emailAddress ?? '') !== (body.emailAddress ?? '') ||
      (current.freeText1 ?? '') !== (body.freeText1 ?? '')
    );
  }
}