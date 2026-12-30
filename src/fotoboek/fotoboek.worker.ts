import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cronjob } from '../cron/cronjob';
import { HeliosMqttEvent, MQTT_LEDEN } from '../mqtt/mqtt.events';
import { ELIMINEER, VERWIJDERD } from '../mqtt/mqtt.types';
import { LidRecord } from '../helios/helios.leden';
import { LoginService } from '../helios/apiservice/login.service';
import { LedenService } from '../helios/apiservice/leden.service';
import { GoogleAccountService } from '../google/google.account.service';
import { ErrorMailService } from '../common/error-mail.service';
import { ImmichAlbum, ImmichApiService, ImmichGebruiker } from './immich-api.service';
import { FOTOBOEK_LIDTYPES } from './fotoboek.lidtypes';
import { avatarTijd, downloadAvatar } from '../helios/helios.avatar';
import { AlbumLid, AlbumRol, AlbumWijzigingen, bepaalAlbumWijzigingen, jaarVanAlbum, parseAlbumNamen, rolVoorAlbum } from './fotoboek.albums';

const CRON_EXPRESSION = process.env.CRON_FOTOBOEK_BULKSYNC || '10 3 * * *';
const CRON_TIMEZONE = process.env.TZ || 'Europe/Amsterdam';

// Vangnet: vindt de bulk sync meer te verwijderen gebruikers (of albumleden) dan dit, dan wordt er niets verwijderd
// en volgt een mail. Beschermt tegen een lege of onvolledige ledenlijst uit Helios die anders alles zou verwijderen.
const MAX_TE_VERWIJDEREN = Number(process.env.FOTOBOEK_MAX_TE_VERWIJDEREN ?? 10);

// aantal recente jaren (huidig jaar meegeteld) waarin leden foto's mogen uploaden in het jaaralbum; 0 = alle jaren
const EDITOR_JAREN = Number(process.env.FOTOBOEK_EDITOR_JAREN || 0);

// albums die naast de jaaralbums gedeeld worden, leden krijgen er de rol viewer
const EXTRA_ALBUMS = parseAlbumNamen(process.env.FOTOBOEK_ALBUMS);

// een gedeeld album met de rol van de leden erin
interface GedeeldAlbum {
  album: ImmichAlbum;
  rol: AlbumRol;
  afdwingen: boolean;   // jaaralbum: rol wordt gecorrigeerd. Ander album: een handmatig aangepaste rol blijft staan
}

/**
 * Houdt de gebruikers van het fotoboek (Immich) in sync met de vliegende leden in Helios, en geeft ze toegang
 * tot de gedeelde albums.
 *
 * Een lid krijgt een gebruiker als het niet verwijderd is, een GMAIL heeft en een lidtype uit FOTOBOEK_LIDTYPES.
 * Het e-mailadres van de gebruiker is het Google Workspace adres (GMAIL@GOOGLE_DOMAIN), daarmee logt het lid in
 * via Google. Immich kent geen extern ID, de gebruiker wordt dus aan het lid gekoppeld via het e-mailadres.
 *
 * Gedeelde albums zijn albums van het account van de koppeling: alle jaaralbums (naam is een jaartal vanaf 2000)
 * en de albums uit FOTOBOEK_ALBUMS. Het album van het huidige jaar wordt zo nodig aangemaakt. Zie rolVoorAlbum
 * voor de rol van de leden.
 *
 * Alleen gebruikers met een adres in GOOGLE_DOMAIN worden beheerd; beheerders en het account van de koppeling
 * zelf worden nooit verwijderd, niet als gebruiker en niet uit een album. Verwijderen van een gebruiker is een
 * soft delete, binnen de wachttijd van Immich wordt een teruggekeerd lid hersteld met zijn eigen foto's.
 */
@Injectable()
export class FotoboekWorker implements OnApplicationBootstrap {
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
    this.logger.log(`${FotoboekWorker.name}: editor in jaaralbums: ${EDITOR_JAREN > 0 ? `laatste ${EDITOR_JAREN} jaar` : 'alle jaren'}, extra albums: ${EXTRA_ALBUMS.length ? EXTRA_ALBUMS.join(' | ') : '(geen)'}`);
  }

  private isGeconfigureerd(): boolean {
    return this.api.isGeconfigureerd() && this.accountService.isGeconfigureerd();
  }

  private inWachtrij(taak: () => Promise<void>): Promise<void> {
    this.wachtrij = this.wachtrij.then(taak);
    return this.wachtrij;
  }

  // bij het opstarten het album van het huidige jaar aanmaken als het er nog niet is, voor het geval de applicatie
  // niet draaide toen de bulk sync van 1 januari had moeten lopen
  onApplicationBootstrap(): void {
    if (!this.isGeconfigureerd()) return;

    void this.inWachtrij(async () => {
      try {
        const gebruikers = await this.api.getGebruikers();
        const leden = gebruikers.filter((g) => this.isBeheerd(g) && !g.deletedAt).map((g) => g.id);
        await this.zorgVoorJaarAlbum(await this.api.getEigenAlbums(), new Set(leden));
      } catch (err) {
        this.logger.error(`Fotoboek: album van dit jaar controleren bij het opstarten mislukt: ${err}`);
        await this.errorMail.sendSyncError('Fotoboek: album van dit jaar controleren bij het opstarten mislukt', err);
      }
    });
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
    // nu niet en vroeger niet in het fotoboek (bv. een DDWV vlieger): niets te doen, ook niet als het fotoboek
    // onbereikbaar is. Een gemiste wijziging van lidtype wordt opgevangen door de bulk sync
    if (!this.hoortInFotoboek(lid) && !this.hoortInFotoboek(voor)) return;

    const verwijderEvent = event.type === VERWIJDERD || event.type === ELIMINEER;
    await this.inWachtrij(async () => {
      try {
        await this.syncLid(lid, voor, verwijderEvent, await this.api.getGebruikers(), true);
      } catch (err) {
        this.logger.error(`Fotoboek sync mislukt voor ${lid.NAAM} (${lid.ID}): ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek sync mislukt voor ${lid.NAAM} (${lid.ID})`, err);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Bulk sync: vangt gemiste MQTT events op, deelt nieuwe albums en maakt het album van het nieuwe jaar aan
  // ---------------------------------------------------------------------------

  @Cronjob({
    naam: 'fotoboek',
    schema: CRON_EXPRESSION,
    omschrijving: 'Gebruikers en albums van het fotoboek bijwerken'
  }, CRON_TIMEZONE)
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
        await this.syncLid(lid, null, false, gebruikers, false);
        ok++;
      } catch (err) {
        mislukt++;
        this.logger.error(`Fotoboek bulk sync mislukt voor ${lid.NAAM} (${lid.ID}): ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek bulk sync mislukt voor ${lid.NAAM} (${lid.ID})`, err);
      }
    }
    this.logger.log(`Fotoboek bulk sync gebruikers gereed: ${ok} ok, ${mislukt} mislukt`);

    // met fouten is het beeld mogelijk onvolledig: dan wel toevoegen aan albums, maar niets verwijderen
    const verwijderen = mislukt === 0;
    if (!verwijderen) this.logger.warn('Verwijderen uit albums en van gebruikers zonder recht overgeslagen omdat de bulk sync fouten had');

    // de gewenste leden van de albums: de gebruikers van de leden met recht
    const gewenstEmails = new Set(metRecht.map((l) => this.email(l)!));
    const gewenst = new Set(gebruikers.filter((g) => !g.deletedAt && gewenstEmails.has(g.email.toLowerCase())).map((g) => g.id));

    try {
      await this.syncAlbums(gewenst, gebruikers, verwijderen);
    } catch (err) {
      this.logger.error(`Fotoboek albums bijwerken mislukt: ${err}`);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: albums bijwerken mislukt', err);
    }

    if (!verwijderen) return;
    try {
      await this.verwijderZonderRecht(gewenstEmails);
    } catch (err) {
      this.logger.error(`Verwijderen fotoboek gebruikers zonder recht mislukt: ${err}`);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: verwijderen gebruikers zonder recht mislukt', err);
    }
  }

  /**
   * Verwijdert beheerde gebruikers (adres in GOOGLE_DOMAIN) die bij geen lid met recht horen: een lid dat
   * verwijderd is, een ander lidtype heeft gekregen of geen GMAIL meer heeft, ook als het MQTT event gemist is.
   */
  private async verwijderZonderRecht(gewenst: ReadonlySet<string>): Promise<void> {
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
  // Gedeelde albums
  // ---------------------------------------------------------------------------

  /**
   * Brengt de leden van alle gedeelde albums in de gewenste toestand: ontbrekende leden toevoegen, de rol in
   * jaaralbums corrigeren en (als verwijderen true is) beheerde gebruikers zonder recht eruit halen.
   */
  private async syncAlbums(gewenst: ReadonlySet<string>, gebruikers: ImmichGebruiker[], verwijderen: boolean): Promise<void> {
    const perId = new Map(gebruikers.map((g) => [g.id, g]));
    const isBeheerd = (userId: string): boolean => {
      const gebruiker = perId.get(userId);
      return !!gebruiker && this.isBeheerd(gebruiker);
    };

    const albums = await this.zorgVoorJaarAlbum(await this.api.getEigenAlbums(), gewenst);
    const gedeeld = this.gedeeldeAlbums(albums, true);

    // eerst alle wijzigingen bepalen, zodat het vangnet over alle albums samen telt
    const perAlbum: { album: ImmichAlbum; wijzigingen: AlbumWijzigingen }[] = [];
    for (const { album, rol, afdwingen } of gedeeld) {
      const huidig = this.huidigeLeden(album);
      perAlbum.push({ album, wijzigingen: bepaalAlbumWijzigingen(huidig, gewenst, rol, afdwingen, isBeheerd) });
    }

    const aantalVerwijderen = perAlbum.reduce((n, a) => n + a.wijzigingen.verwijderen.length, 0);
    if (verwijderen && aantalVerwijderen > MAX_TE_VERWIJDEREN) {
      const melding = `${aantalVerwijderen} leden zonder recht in gedeelde albums gevonden, meer dan het maximum van ${MAX_TE_VERWIJDEREN}. ` +
        `Er is niemand uit een album gehaald. Controleer handmatig:\n` +
        perAlbum.flatMap((a) => a.wijzigingen.verwijderen.map((id) => `${a.album.albumName}: ${perId.get(id)?.email ?? id}`)).join('\n');
      this.logger.warn(melding);
      await this.errorMail.sendSyncError('Fotoboek bulk sync: te veel leden zonder recht in albums, niemand verwijderd', melding);
      verwijderen = false;
    }

    for (const { album, wijzigingen } of perAlbum) {
      try {
        await this.pasAlbumAan(album, wijzigingen, verwijderen, perId);
      } catch (err) {
        this.logger.error(`Fotoboek album '${album.albumName}' bijwerken mislukt: ${err}`);
        await this.errorMail.sendSyncError(`Fotoboek bulk sync: album '${album.albumName}' bijwerken mislukt`, err);
      }
    }
    this.logger.log(`Fotoboek albums gereed: ${gedeeld.length} gedeelde albums`);
  }

  /** Voegt één gebruiker toe aan alle gedeelde albums (met de juiste rol), of haalt hem eruit als recht false is */
  private async syncAlbumsVoorGebruiker(gebruiker: ImmichGebruiker, recht: boolean): Promise<void> {
    const gewenst = new Set(recht ? [gebruiker.id] : []);
    const isBeheerd = (userId: string): boolean => userId === gebruiker.id && this.isBeheerd(gebruiker);
    const perId = new Map([[gebruiker.id, gebruiker]]);

    // een ontbrekend jaaralbum wordt hier niet aangemaakt: dan zou alleen dit lid erin staan. Dat doen de bulk
    // sync en het opstarten, met alle leden
    for (const { album, rol, afdwingen } of this.gedeeldeAlbums(await this.api.getEigenAlbums(), false)) {
      // alleen deze gebruiker bekijken: de andere leden van het album zijn voor de bulk sync
      const huidig = this.huidigeLeden(album).filter((l) => l.userId === gebruiker.id);
      await this.pasAlbumAan(album, bepaalAlbumWijzigingen(huidig, gewenst, rol, afdwingen, isBeheerd), true, perId);
    }
  }

  private async pasAlbumAan(album: ImmichAlbum, wijzigingen: AlbumWijzigingen, verwijderen: boolean, perId: Map<string, ImmichGebruiker>): Promise<void> {
    const naam = (id: string): string => perId.get(id)?.email ?? id;

    if (wijzigingen.toevoegen.length > 0) {
      this.logger.log(`Fotoboek album '${album.albumName}': toevoegen ${wijzigingen.toevoegen.map((l) => `${naam(l.userId)} (${l.rol})`).join(', ')}`);
      // één call per rol
      for (const rol of ['editor', 'viewer'] as AlbumRol[]) {
        await this.api.voegLedenToe(album.id, wijzigingen.toevoegen.filter((l) => l.rol === rol));
      }
    }

    for (const lid of wijzigingen.rolWijzigen) {
      this.logger.log(`Fotoboek album '${album.albumName}': ${naam(lid.userId)} wordt ${lid.rol}`);
      await this.api.wijzigRol(album.id, lid.userId, lid.rol);
    }

    if (!verwijderen) return;
    for (const userId of wijzigingen.verwijderen) {
      this.logger.log(`Fotoboek album '${album.albumName}': ${naam(userId)} heeft geen recht, verwijderen uit album`);
      await this.api.verwijderLid(album.id, userId);
    }
  }

  /**
   * Maakt het album van het huidige jaar aan als het er niet is, met de gewenste leden als editor.
   * Geeft de albums terug, met het nieuwe album erbij.
   */
  private async zorgVoorJaarAlbum(albums: ImmichAlbum[], gewenst: ReadonlySet<string>): Promise<ImmichAlbum[]> {
    const naam = String(new Date().getFullYear());
    if (albums.some((a) => a.albumName.trim() === naam)) return albums;

    const rol = rolVoorAlbum(naam, Number(naam), EDITOR_JAREN);
    const leden: AlbumLid[] = [...gewenst].map((userId) => ({ userId, rol }));
    this.logger.log(`Fotoboek album '${naam}' bestaat niet, aanmaken met ${leden.length} leden (${rol})`);
    return [...albums, await this.api.maakAlbum(naam, leden)];
  }

  /** De gedeelde albums uit de albums van het account: jaaralbums en FOTOBOEK_ALBUMS, met de rol van de leden */
  private gedeeldeAlbums(albums: ImmichAlbum[], meldOntbrekend: boolean): GedeeldAlbum[] {
    const huidigJaar = new Date().getFullYear();
    const extra = new Set(EXTRA_ALBUMS);
    const gedeeld: GedeeldAlbum[] = [];

    for (const album of albums) {
      const naam = album.albumName.trim();
      const jaaralbum = jaarVanAlbum(naam) !== null;
      if (!jaaralbum && !extra.has(naam)) continue;
      gedeeld.push({ album, rol: rolVoorAlbum(naam, huidigJaar, EDITOR_JAREN), afdwingen: jaaralbum });
    }

    if (meldOntbrekend) {
      const namen = new Set(albums.map((a) => a.albumName.trim()));
      for (const naam of EXTRA_ALBUMS.filter((n) => !namen.has(n))) {
        this.logger.warn(`Album '${naam}' uit FOTOBOEK_ALBUMS bestaat niet in het fotoboek (of is niet van ${this.config.get('IMMICH_USERNAME')})`);
      }
    }
    return gedeeld;
  }

  // de leden van een album, zonder de eigenaar (het account van de koppeling)
  private huidigeLeden(album: ImmichAlbum): AlbumLid[] {
    return album.albumUsers
      .filter((au): au is { user: { id: string; email: string }; role: AlbumRol } => au.role !== 'owner')
      .map((au) => ({ userId: au.user.id, rol: au.role }));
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
   * @param albums         ook de gedeelde albums van deze gebruiker bijwerken (bij de bulk sync gebeurt dat
   *                       voor alle gebruikers tegelijk)
   */
  private async syncLid(lid: LidRecord, voor: LidRecord | null, verwijderEvent: boolean, gebruikers: ImmichGebruiker[], albums: boolean): Promise<void> {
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
      // eerst uit de albums, daarna de gebruiker zelf
      if (albums) await this.syncAlbumsVoorGebruiker(gebruiker, false);
      await this.api.verwijderGebruiker(gebruiker.id);
      gebruiker.deletedAt = new Date().toISOString();
      return;
    }

    const naam = lid.NAAM.trim();
    if (!gebruiker) {
      this.logger.log(`Fotoboek gebruiker ${nieuwEmail} aanmaken voor ${lid.NAAM}`);
      gebruiker = await this.api.maakGebruiker(nieuwEmail!, naam);
      gebruikers.push(gebruiker);
    } else {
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

    await this.syncFoto(gebruiker, lid);
    if (albums) await this.syncAlbumsVoorGebruiker(gebruiker, true);
  }

  /**
   * Zet de profielfoto gelijk aan de avatar in Helios (AVATAR), als de gebruiker nog geen foto heeft of de avatar
   * nieuwer is dan de foto (tijdstempel in de bestandsnaam van AVATAR tegen profileChangedAt). Zet het lid zelf een
   * andere foto in het fotoboek, dan blijft die staan tot het lid een nieuwe avatar in Helios zet.
   *
   * Zonder AVATAR (geen foto, of PRIVACY) gebeurt er niets: Immich kan niet bijhouden of een foto van de koppeling
   * komt of door het lid zelf gezet is, dus een foto wordt nooit verwijderd.
   *
   * Een mislukte foto mag de sync van de gebruiker niet laten falen: alleen een waarschuwing, de volgende sync
   * probeert het opnieuw.
   */
  private async syncFoto(gebruiker: ImmichGebruiker, lid: LidRecord): Promise<void> {
    const url = lid.AVATAR?.trim();
    if (!url) return;

    if (gebruiker.profileImagePath) {
      const tijd = avatarTijd(url);
      if (!tijd || tijd <= new Date(gebruiker.profileChangedAt)) return;
    }

    try {
      const foto = await downloadAvatar(url);
      this.logger.log(`Fotoboek profielfoto van ${gebruiker.email} zetten (${foto.mimeType}, ${foto.data.length} bytes)`);
      await this.api.zetProfielfoto(gebruiker, foto);
      gebruiker.profileImagePath = 'gezet';
      gebruiker.profileChangedAt = new Date().toISOString();
    } catch (err) {
      this.logger.warn(`Fotoboek profielfoto van ${lid.NAAM} (${lid.ID}) niet bijgewerkt: ${err}`);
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
    return !lid.VERWIJDERD && this.hoortInFotoboek(lid);
  }

  // GMAIL en een lidtype van het fotoboek; ook waar voor een verwijderd lid, dat kan nog een gebruiker hebben
  private hoortInFotoboek(lid: LidRecord | null): boolean {
    return !!lid && !!this.email(lid) && FOTOBOEK_LIDTYPES.has(lid.LIDTYPE_ID);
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
