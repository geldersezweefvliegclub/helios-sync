import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { HeliosMqttEvent, MQTT_LEDEN } from '../mqtt/mqtt.events';
import { ELIMINEER, VERWIJDERD } from '../mqtt/mqtt.types';
import { LidRecord } from '../helios/helios.leden';
import { LoginService } from '../helios/apiservice/login.service';
import { LedenService } from '../helios/apiservice/leden.service';
import { GoogleAccountService } from '../google/google.account.service';
import { ErrorMailService } from '../common/error-mail.service';
import { ImmichApiService, ImmichGebruiker } from './immich-api.service';
import { FOTOBOEK_LIDTYPES } from './fotoboek.lidtypes';

const CRON_EXPRESSION = process.env.CRON_FOTOBOEK_BULKSYNC || '10 3 * * *';
const CRON_TIMEZONE = process.env.TZ || 'Europe/Amsterdam';

// Vangnet: vindt de bulk sync meer te verwijderen gebruikers dan dit, dan wordt er niets verwijderd en volgt een
// mail. Beschermt tegen een lege of onvolledige ledenlijst uit Helios die anders alle gebruikers zou verwijderen.
const MAX_TE_VERWIJDEREN = Number(process.env.FOTOBOEK_MAX_TE_VERWIJDEREN ?? 10);

/**
 * Houdt de gebruikers van het fotoboek (Immich) in sync met de vliegende leden in Helios.
 *
 * Een lid krijgt een gebruiker als het niet verwijderd is, een GMAIL heeft en een lidtype uit FOTOBOEK_LIDTYPES.
 * Het e-mailadres van de gebruiker is het Google Workspace adres (GMAIL@GOOGLE_DOMAIN), daarmee logt het lid in
 * via Google. Immich kent geen extern ID, de gebruiker wordt dus aan het lid gekoppeld via het e-mailadres.
 *
 * Alleen gebruikers met een adres in GOOGLE_DOMAIN worden beheerd; beheerders en het account van de koppeling
 * zelf worden nooit verwijderd. Verwijderen is een soft delete, binnen de wachttijd van Immich wordt een
 * teruggekeerd lid hersteld met zijn albums.
 */
@Injectable()
export class FotoboekWorker {
  private readonly logger = new Logger(FotoboekWorker.name);

  // alle wijzigingen in het fotoboek één voor één, anders kunnen twee events voor hetzelfde lid allebei een
  // gebruiker aanmaken. Taken in de wachtrij vangen hun eigen fouten af, een rejected Promise zou de keten breken
  private wachtrij: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: ImmichApiService,
    private readonly config: ConfigService,
    private readonly accountService: GoogleAccountService,
    private readonly errorMail: ErrorMailService,
    private readonly loginService: LoginService,
    private readonly ledenService: LedenService,
  ) {
    this.logger.log(`${FotoboekWorker.name}: Cron expressie: ${CRON_EXPRESSION} (${CRON_TIMEZONE})`);
  }

  private isGeconfigureerd(): boolean {
    return this.api.isGeconfigureerd() && this.accountService.isGeconfigureerd();
  }

  private inWachtrij(taak: () => Promise<void>): Promise<void> {
    this.wachtrij = this.wachtrij.then(taak);
    return this.wachtrij;
  }

  // ---------------------------------------------------------------------------
  // MQTT event: lid toegevoegd / gewijzigd / verwijderd
  // ---------------------------------------------------------------------------

  @OnEvent(MQTT_LEDEN, { async: true })
  async onLidGewijzigd(event: HeliosMqttEvent): Promise<void> {
    if (!this.isGeconfigureerd()) {
      this.logger.verbose('IMMICH_USERNAME / IMMICH_PASSWORD of GOOGLE_DOMAIN niet geconfigureerd, overslaan');
      return;
    }

    // bij definitief verwijderen is er geen resultaat, dan de oude toestand gebruiken
    const lid = (event.resultaat ?? event.voor) as unknown as LidRecord | null;
    const voor = event.voor as unknown as LidRecord | null;
    if (!lid) return;
    if (!this.email(lid) && !this.email(voor)) return;   // geen GMAIL, nu niet en vroeger niet

    const verwijderEvent = event.type === VERWIJDERD || event.type === ELIMINEER;
    await this.inWachtrij(async () => {
      try {
        await this.syncLid(lid, voor, verwijderEvent, await this.api.getGebruikers());
      } catch (err) {
        this.logger.error(`Fotoboek sync mislukt voor ${lid.NAAM} (${lid.ID}): ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek sync mislukt voor ${lid.NAAM} (${lid.ID})`, err);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Bulk sync: vangt gemiste MQTT events op
  // ---------------------------------------------------------------------------

  @Cron(CRON_EXPRESSION, { timeZone: CRON_TIMEZONE })
  async runBulkSync(): Promise<void> {
    if (!this.isGeconfigureerd()) {
      this.logger.verbose('IMMICH_USERNAME / IMMICH_PASSWORD of GOOGLE_DOMAIN niet geconfigureerd, bulk sync overgeslagen');
      return;
    }
    await this.inWachtrij(() => this.bulkSync());
  }

  private async bulkSync(): Promise<void> {
    this.logger.log('Start fotoboek bulk sync van alle Helios leden');

    let actief: LidRecord[];
    let gebruikers: ImmichGebruiker[];
    try {
      await this.loginService.zorgVoorSessie();
      actief = (await this.ledenService.getLeden(false)).filter((l) => !l.VERWIJDERD);
      gebruikers = await this.api.getGebruikers();
    } catch (err) {
      this.logger.error(`Ophalen leden of fotoboek gebruikers mislukt: ${err}`);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: ophalen leden of gebruikers mislukt', err);
      return;
    }

    // leden met recht op een gebruiker; zonder één enkele liever niets doen dan alles verwijderen
    const metRecht = actief.filter((l) => this.heeftRecht(l));
    if (metRecht.length === 0) {
      this.logger.warn('Geen enkel lid met recht op een fotoboek gebruiker uit Helios ontvangen, bulk sync overgeslagen');
      return;
    }

    let ok = 0;
    let mislukt = 0;
    for (const lid of metRecht) {
      try {
        await this.syncLid(lid, null, false, gebruikers);
        ok++;
      } catch (err) {
        mislukt++;
        this.logger.error(`Fotoboek bulk sync mislukt voor ${lid.NAAM} (${lid.ID}): ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek bulk sync mislukt voor ${lid.NAAM} (${lid.ID})`, err);
      }
    }
    this.logger.log(`Fotoboek bulk sync gereed: ${ok} ok, ${mislukt} mislukt`);

    if (mislukt > 0) {
      this.logger.warn('Verwijderen gebruikers zonder recht overgeslagen omdat de bulk sync fouten had');
      return;
    }

    try {
      await this.verwijderZonderRecht(metRecht);
    } catch (err) {
      this.logger.error(`Verwijderen fotoboek gebruikers zonder recht mislukt: ${err}`);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: verwijderen gebruikers zonder recht mislukt', err);
    }
  }

  /**
   * Verwijdert beheerde gebruikers (adres in GOOGLE_DOMAIN) die bij geen lid met recht horen: een lid dat
   * verwijderd is, een ander lidtype heeft gekregen of geen GMAIL meer heeft, ook als het MQTT event gemist is.
   */
  private async verwijderZonderRecht(metRecht: LidRecord[]): Promise<void> {
    const gewenst = new Set(metRecht.map((l) => this.email(l)!));
    const gebruikers = await this.api.getGebruikers();
    const teVerwijderen = gebruikers.filter((g) => this.isBeheerd(g) && !g.deletedAt && !gewenst.has(g.email.toLowerCase()));

    this.logger.log(`Fotoboek gebruikers zonder recht: ${teVerwijderen.length} gevonden (${gewenst.size} leden met recht)`);
    if (teVerwijderen.length === 0) return;

    if (teVerwijderen.length > MAX_TE_VERWIJDEREN) {
      const melding = `${teVerwijderen.length} fotoboek gebruikers zonder recht gevonden, meer dan het maximum van ${MAX_TE_VERWIJDEREN}. ` +
        `Er is niets verwijderd. Controleer handmatig:\n${teVerwijderen.map((g) => g.email).join('\n')}`;
      this.logger.warn(melding);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: te veel gebruikers zonder recht, niets verwijderd', melding);
      return;
    }

    for (const gebruiker of teVerwijderen) {
      try {
        this.logger.log(`Fotoboek gebruiker ${gebruiker.email} hoort bij geen lid met recht, verwijderen`);
        await this.api.verwijderGebruiker(gebruiker.id);
      } catch (err) {
        this.logger.error(`Verwijderen fotoboek gebruiker ${gebruiker.email} mislukt: ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek bulk sync: verwijderen gebruiker ${gebruiker.email} mislukt`, err);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Sync van één lid
  // ---------------------------------------------------------------------------

  /**
   * Brengt de fotoboek gebruiker van één lid in de gewenste toestand: aanmaken, herstellen, bijwerken
   * (naam, of e-mailadres na een gewijzigde GMAIL) of verwijderen.
   *
   * @param lid            nieuwe toestand van het lid (bij definitief verwijderen de laatst bekende toestand)
   * @param voor           oude toestand van het lid, null als die onbekend is
   * @param verwijderEvent het lid is in Helios verwijderd
   * @param gebruikers     alle gebruikers van het fotoboek, wordt bijgewerkt met de wijzigingen
   */
  private async syncLid(lid: LidRecord, voor: LidRecord | null, verwijderEvent: boolean, gebruikers: ImmichGebruiker[]): Promise<void> {
    const nieuwEmail = this.email(lid);
    const oudEmail = this.email(voor);

    // de gebruiker staat na een gewijzigde GMAIL nog onder het oude adres
    let gebruiker = nieuwEmail ? this.zoek(gebruikers, nieuwEmail) : null;
    if (!gebruiker && oudEmail && oudEmail !== nieuwEmail) gebruiker = this.zoek(gebruikers, oudEmail);

    if (verwijderEvent || !this.heeftRecht(lid)) {
      if (!gebruiker || gebruiker.deletedAt) return;
      if (!this.isBeheerd(gebruiker)) {
        this.logger.warn(`Fotoboek gebruiker ${gebruiker.email} van ${lid.NAAM} is beheerder of de koppeling zelf, niet verwijderd`);
        return;
      }
      this.logger.log(`Lid ${lid.NAAM} (LIDTYPE_ID=${lid.LIDTYPE_ID}, VERWIJDERD=${lid.VERWIJDERD}) heeft geen recht meer op het fotoboek, gebruiker ${gebruiker.email} verwijderen`);
      await this.api.verwijderGebruiker(gebruiker.id);
      gebruiker.deletedAt = new Date().toISOString();
      return;
    }

    const naam = lid.NAAM.trim();
    if (!gebruiker) {
      this.logger.log(`Fotoboek gebruiker ${nieuwEmail} aanmaken voor ${lid.NAAM}`);
      gebruikers.push(await this.api.maakGebruiker(nieuwEmail!, naam));
      return;
    }

    if (gebruiker.deletedAt) {
      this.logger.log(`Fotoboek gebruiker ${gebruiker.email} van ${lid.NAAM} herstellen`);
      Object.assign(gebruiker, await this.api.herstelGebruiker(gebruiker.id));
    }

    const wijzigingen: { email?: string; name?: string } = {};
    if (gebruiker.email.toLowerCase() !== nieuwEmail) wijzigingen.email = nieuwEmail!;
    if (gebruiker.name !== naam) wijzigingen.name = naam;
    if (Object.keys(wijzigingen).length > 0) {
      this.logger.log(`Fotoboek gebruiker ${gebruiker.email} van ${lid.NAAM} bijwerken: ${JSON.stringify(wijzigingen)}`);
      Object.assign(gebruiker, await this.api.wijzigGebruiker(gebruiker.id, wijzigingen));
    }
  }

  // ---------------------------------------------------------------------------
  // Hulpfuncties
  // ---------------------------------------------------------------------------

  // e-mailadres van de fotoboek gebruiker van een lid: het Google Workspace adres, null zonder GMAIL
  private email(lid: LidRecord | null): string | null {
    const gmail = lid?.GMAIL?.trim();
    return gmail ? this.accountService.emailAdres(gmail) : null;
  }

  private heeftRecht(lid: LidRecord): boolean {
    return !lid.VERWIJDERD && !!this.email(lid) && FOTOBOEK_LIDTYPES.has(lid.LIDTYPE_ID);
  }

  private zoek(gebruikers: ImmichGebruiker[], email: string): ImmichGebruiker | null {
    return gebruikers.find((g) => g.email.toLowerCase() === email) ?? null;
  }

  // alleen gebruikers in GOOGLE_DOMAIN worden door de koppeling beheerd, nooit beheerders of het eigen account
  private isBeheerd(gebruiker: ImmichGebruiker): boolean {
    const email = gebruiker.email.toLowerCase();
    const domein = '@' + this.accountService.emailAdres('x').split('@')[1];
    const eigen = this.config.get<string>('IMMICH_USERNAME')?.trim().toLowerCase();
    return email.endsWith(domein) && !gebruiker.isAdmin && email !== eigen;
  }
}
