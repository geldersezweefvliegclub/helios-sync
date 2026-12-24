import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cronjob } from '../cron/cronjob';
import { ContributieFactuurEvent, DdwvFactuurEvent, HeliosMqttEvent, MQTT_FACTUUR_CONTRIBUTIE, MQTT_FACTUUR_DDWV, MQTT_LEDEN } from '../mqtt/mqtt.events';
import { LidRecord } from '../helios/helios.leden';
import { LoginService } from '../helios/apiservice/login.service';
import { LedenService } from '../helios/apiservice/leden.service';
import { FacturenService } from '../helios/apiservice/facturen.service';
import { EboekhoudenApiService, EbInvoice, EbInvoiceEmail, EbInvoiceItem, EbMemberBody } from './eboekhouden-api.service';
import { ErrorMailService } from '../common/error-mail.service';

// een factuur zoals hij in e-Boekhouden aangemaakt wordt; onContributieFactuur en onDdwvFactuur zetten hun bericht
// hierin om, zodat beide via dezelfde functies (verwerkFactuur, factuur2eBoekhouden) naar e-Boekhouden gaan
interface EbFactuur {
  omschrijving: string;           // voor de log en de foutmail, bijv. "contributiefactuur 12 voor Jan (LIDNR=123)"
  lidnr: string | null;
  referentie: string;             // unieke referentie, voor de duplicaat check (max 50 tekens)
  sjabloon: string;               // naam van het factuursjabloon in e-Boekhouden
  datum: string;                  // YYYY-MM-DD
  tekst: string | null;
  regels: EbFactuurRegel[];
  email?: EbInvoiceEmail;         // gezet: e-Boekhouden mailt de factuur direct naar het lid
  verwerken?: boolean;            // true: de factuur ook in de boekhouding verwerken (mutatie)
}

interface EbFactuurRegel {
  grootboek: string | null;       // code van de grootboekrekening
  code: string | null;            // regelcode op de factuur
  omschrijving: string;
  aantal: number;
  prijs: number;                  // per eenheid
}

interface HeliosLidExtended extends LidRecord {
  ADRES?: string;
  POSTCODE?: string;
  WOONPLAATS?: string;
  TELEFOON?: string;
}

const CRON_EXPRESSION = process.env.CRON_EB_BULKSYNC || '0 3 * * *';
const CRON_TIMEZONE = process.env.TZ || 'Europe/Amsterdam';

// directory voor de factuur logfiles (factuur-<jaar>.log), bestaat de directory niet dan wordt er niet gelogd
const FACTUUR_LOG_DIR = 'eboekhouden.log';

// instellingen voor facturen in e-Boekhouden
const BETAALTERMIJN = Number(process.env.EB_BETAALTERMIJN || 14);                               // dagen
const SJABLOON_CONTRIBUTIE = process.env.EB_SJABLOON_CONTRIBUTIE || 'Factuur Lidmaatschap';     // factuur_contributie
const SJABLOON_DDWV = process.env.EB_SJABLOON_DDWV || 'Factuur Lid';                            // factuur_ddwv
const TEGENREKENING_CONTRIBUTIE = process.env.EB_TEGENREKENING_CONTRIBUTIE || '1800';           // grootboek contributie

// afzender van de e-mail waarmee e-Boekhouden een DDWV factuur naar het lid stuurt
const DDWV_EMAIL = process.env.EB_DDWV_EMAIL || 'ddwv@gezc.org';
const DDWV_EMAIL_NAAM = process.env.EB_DDWV_EMAIL_NAAM || 'DDWV GeZC';

const vandaag = () => new Intl.DateTimeFormat('sv-SE', { timeZone: CRON_TIMEZONE }).format(new Date());   // YYYY-MM-DD

const escapeHtml = (tekst: string) =>
  tekst.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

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
  // MQTT event: factuur_contributie van Helios.js (gezc/helios/factuur)
  //  - sjabloon SJABLOON_CONTRIBUTIE, grootboek TEGENREKENING_CONTRIBUTIE, regelcode de lidmaatschapscode
  //  - referentie "Helios factuur <FACTUUR_ID>"
  //  - het factuurnummer komt terug in FACTUUR_NUMMER van de factuur
  // ---------------------------------------------------------------------------

  @OnEvent(MQTT_FACTUUR_CONTRIBUTIE, { async: true })
  async onContributieFactuur(event: ContributieFactuurEvent): Promise<void> {
    const bericht = event.bericht;
    await this.logFactuur(`Contributiefactuur ontvangen:\n${JSON.stringify(bericht, null, 2)}`);

    const factuur: EbFactuur = {
      omschrijving: `contributiefactuur ${bericht.FACTUUR_ID} voor ${bericht.NAAM} (LIDNR=${bericht.LIDNR})`,
      lidnr: bericht.LIDNR,
      referentie: `Helios factuur ${bericht.FACTUUR_ID}`,
      sjabloon: SJABLOON_CONTRIBUTIE,
      datum: bericht.DATUM,
      tekst: bericht.OMSCHRIJVING,
      regels: (bericht.REGELS ?? []).map((regel) => ({
        grootboek: TEGENREKENING_CONTRIBUTIE,
        code: regel.CODE,
        omschrijving: regel.OMSCHRIJVING ?? bericht.OMSCHRIJVING ?? '',
        aantal: regel.AANTAL,
        prijs: regel.BEDRAG_PER_EENHEID,
      })),
    };

    await this.verwerkFactuur(factuur, async ({ invoiceNumber }) => {
      if (!bericht.FACTUUR_GUID) throw new Error('Contributiefactuur heeft geen FACTUUR_GUID');
      await this.facturenService.saveFactuurNummer(bericht.FACTUUR_GUID, invoiceNumber);
    });
  }

  // ---------------------------------------------------------------------------
  // MQTT event: factuur_ddwv van Helios.js (gezc/helios/factuur)
  //  - sjabloon SJABLOON_DDWV, grootboek CODE (EXT_REF van het transactietype), regelcode TRANSACTIE_ID
  //  - referentie "Helios transactie <laagste TRANSACTIE_ID>"; een transactie komt maar op één factuur, dus dat
  //    is uniek per factuur
  //  - e-Boekhouden mailt de factuur direct naar het lid en verwerkt hem in de boekhouding
  //  - de factuurdatum is vandaag, niet de vliegdag: een factuur na een opgelost bezwaar kan weken later komen, de
  //    betaaltermijn begint dan pas als het lid hem krijgt. De vliegdag staat in de tekst van de factuur
  //  - het factuurnummer komt terug in EXT_REF van iedere transactie op de factuur, de link naar de pdf in BETAAL_URL
  // ---------------------------------------------------------------------------

  @OnEvent(MQTT_FACTUUR_DDWV, { async: true })
  async onDdwvFactuur(event: DdwvFactuurEvent): Promise<void> {
    const bericht = event.bericht;
    await this.logFactuur(`DDWV factuur ontvangen:\n${JSON.stringify(bericht, null, 2)}`);

    const regels = bericht.REGELS ?? [];
    const ids = regels.map((r) => r.TRANSACTIE_ID).filter((id): id is number => id != null);
    const factuur: EbFactuur = {
      omschrijving: `DDWV factuur ${bericht.DATUM} voor ${bericht.NAAM} (LIDNR=${bericht.LIDNR})`,
      lidnr: bericht.LIDNR,
      referentie: ids.length ? `Helios transactie ${Math.min(...ids)}` : '',
      sjabloon: SJABLOON_DDWV,
      datum: vandaag(),
      tekst: bericht.OMSCHRIJVING,
      email: this.ddwvEmail(bericht.NAAM, bericht.DATUM),
      verwerken: true,
      regels: regels.map((regel) => ({
        grootboek: regel.CODE,
        code: regel.TRANSACTIE_ID?.toString() ?? null,
        omschrijving: regel.OMSCHRIJVING ?? bericht.OMSCHRIJVING ?? '',
        aantal: regel.AANTAL,
        prijs: regel.BEDRAG_PER_EENHEID,
      })),
    };

    await this.verwerkFactuur(factuur, async ({ invoiceNumber, urlPdfFile }) => {
      const guids = regels.map((r) => r.TRANSACTIE_GUID).filter((g): g is string => !!g);
      if (guids.length !== regels.length) throw new Error('Niet alle factuurregels hebben een TRANSACTIE_GUID');
      for (const guid of guids) {
        await this.facturenService.saveTransactieFactuur(guid, invoiceNumber, urlPdfFile);
      }
    });
  }

  // de e-mail waarmee e-Boekhouden de DDWV factuur naar het lid stuurt
  private ddwvEmail(naam: string | null | undefined, vliegdag: string): EbInvoiceEmail {
    const datum = vliegdag.split('-').reverse().join('-');   // dd-MM-yyyy
    return {
      fromEmail: DDWV_EMAIL,
      fromName: DDWV_EMAIL_NAAM,
      subject: `Factuur DDWV vliegdag ${datum}`,
      body: `<p>Beste ${escapeHtml(naam || 'lid')},</p>` +
        `<p>Hierbij ontvang je de factuur voor de DDWV vliegdag van ${datum}.</p>` +
        '<p>Met vriendelijke groet,</p><p>De DDWV coördinator</p>',
    };
  }

  // gedeelde verwerking van een factuur: aanmaken in e-Boekhouden en het factuurnummer terugzetten in Helios
  // (factuurNummer2Helios, verschilt per soort factuur). Ook bij een al bestaande factuur (duplicaat) wordt het
  // factuurnummer teruggezet, dan wordt een eerder mislukte opslag alsnog gedaan. Een fout geeft een foutmail.
  // Facturen worden één voor één verwerkt (factuurWachtrij)
  private async verwerkFactuur(factuur: EbFactuur, factuurNummer2Helios: (invoice: EbInvoice) => Promise<void>): Promise<void> {
    const verwerk = async (): Promise<void> => {
      let invoice: EbInvoice;
      try {
        invoice = await this.factuur2eBoekhouden(factuur);
        this.logger.log(`e-Boekhouden ${factuur.omschrijving}: ${invoice.invoiceNumber} (id ${invoice.id}, totaal ${invoice.totalAmount})`);
      } catch (err) {
        this.logger.error(`e-Boekhouden ${factuur.omschrijving} mislukt: ${err}`);
        await this.errorMail.sendSyncError(`e-Boekhouden ${factuur.omschrijving} mislukt`, err);
        return;
      }

      try {
        await this.loginService.zorgVoorSessie();
        await factuurNummer2Helios(invoice);
      } catch (err) {
        this.logger.error(`Factuurnummer ${invoice.invoiceNumber} van ${factuur.omschrijving} opslaan in Helios mislukt: ${err}`);
        await this.errorMail.sendSyncError(`Factuurnummer ${invoice.invoiceNumber} van ${factuur.omschrijving} opslaan in Helios mislukt`, err);
      }
    };
    this.factuurWachtrij = this.factuurWachtrij.then(verwerk);
    await this.factuurWachtrij;
  }

  // maakt de factuur aan in e-Boekhouden en geeft de aangemaakte factuur van e-Boekhouden terug:
  //  - de relatiecode in e-Boekhouden is het LIDNR
  //  - geen btw
  //  - alleen met factuur.email per e-mail versturen, en alleen met factuur.verwerken in de boekhouding verwerken (DDWV)
  //  - bestaat de factuur al (zelfde referentie) dan wordt de bestaande teruggegeven, en niet nog eens gemaild of verwerkt
  private async factuur2eBoekhouden(factuur: EbFactuur): Promise<EbInvoice> {
    if (!factuur.lidnr) throw new Error('Lid heeft geen LIDNR');
    if (!factuur.regels.length) throw new Error('Factuur heeft geen regels');
    if (!factuur.referentie) throw new Error('Factuur heeft geen referentie');

    const ebLid = await this.api.findMemberByNumber(factuur.lidnr);
    if (!ebLid) throw new Error(`Lid ${factuur.lidnr} niet gevonden in e-Boekhouden`);

    // duplicaat check: bestaat er bij deze relatie al een factuur met dezelfde referentie, dan die teruggeven
    const bestaand = (await this.api.getInvoicesOfRelation(ebLid.id)).find((f) => f.reference === factuur.referentie);
    if (bestaand) {
      this.logger.warn(`Factuur '${factuur.referentie}' bestaat al in e-Boekhouden (${bestaand.invoiceNumber}), niet opnieuw aangemaakt`);
      return this.api.getInvoice(bestaand.id);
    }

    const sjabloon = await this.api.findInvoiceTemplateByName(factuur.sjabloon);
    if (!sjabloon) throw new Error(`Factuursjabloon '${factuur.sjabloon}' niet gevonden in e-Boekhouden`);

    // grootboekrekeningen opzoeken, iedere code maar één keer
    const ledgerIds = new Map<string, number>();
    const items: EbInvoiceItem[] = [];
    for (const regel of factuur.regels) {
      if (!regel.grootboek) throw new Error(`Factuurregel '${regel.omschrijving}' heeft geen grootboekrekening`);

      if (!ledgerIds.has(regel.grootboek)) {
        const ledger = await this.api.findLedgerByCode(regel.grootboek);
        if (!ledger) throw new Error(`Grootboekrekening ${regel.grootboek} niet gevonden in e-Boekhouden`);
        ledgerIds.set(regel.grootboek, ledger.id);
      }

      items.push({
        quantity: regel.aantal,
        code: regel.code ?? undefined,
        description: regel.omschrijving,
        pricePerUnit: regel.prijs,
        vatCode: 'GEEN',
        ledgerId: ledgerIds.get(regel.grootboek)!,
      });
    }

    const created = await this.api.createInvoice({
      relationId: ebLid.id,
      date: factuur.datum,
      termOfPayment: BETAALTERMIJN,
      inExVat: 'EX',
      templateId: sjabloon.id,
      reference: factuur.referentie,
      text: factuur.tekst ?? undefined,
      email: factuur.email,
      mutation: factuur.verwerken ? { description: factuur.tekst ?? undefined } : undefined,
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

  @Cronjob({
    naam: 'eboekhouden',
    schema: CRON_EXPRESSION,
    omschrijving: 'Alle leden bijwerken in e-Boekhouden'
  }, CRON_TIMEZONE)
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