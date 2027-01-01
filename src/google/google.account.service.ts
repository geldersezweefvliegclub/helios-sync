import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { admin_directory_v1, google, licensing_v1 } from 'googleapis';
import { randomBytes } from 'node:crypto';
import { GoogleServiceAccount, laadGoogleCredentials, maakGoogleAuthClient } from './google.credentials';

export type GoogleAccount = admin_directory_v1.Schema$User;

export interface GoogleAccountGegevens {
  gebruikersnaam: string;      // deel vóór de @, het domein komt uit GOOGLE_DOMAIN
  voornaam: string;
  achternaam: string;
  herstelEmail?: string;       // privé e-mailadres van het lid
  herstelTelefoon?: string;    // mobiel nummer van het lid in E.164 notatie, bv. +31612345678
  orgUnit?: string;            // organisatie-eenheid (OU), bv. /DDWV; leeg = GOOGLE_ORG_UNIT
  externId?: string;           // database ID van het lid in Helios, opgeslagen als externalId (type 'organization')
}

// zo lang wordt de lijst met Google groepen bewaard, zie zoekGroepAdres
const GROEPEN_CACHE_MS = 60 * 60 * 1000;

/** Zet een extern ID om naar de externalIds van een Google account */
function externalIds(externId: string | undefined): admin_directory_v1.Schema$UserExternalId[] {
  return externId ? [{ type: 'organization', value: externId }] : [];
}

/** customType van het externalId waarin de AVATAR url staat waarvan de huidige profielfoto komt */
export const AVATAR_MARKER = 'helios-avatar';

/** De AVATAR url waarvan helios-sync de profielfoto gezet heeft, of undefined (geen of zelf gekozen foto) */
export function avatarMarker(account: GoogleAccount): string | undefined {
  const ids = (account.externalIds ?? []) as admin_directory_v1.Schema$UserExternalId[];
  return ids.find((id) => id.type === 'custom' && id.customType === AVATAR_MARKER)?.value ?? undefined;
}

/** Het externe ID (type 'organization') van een Google account, of undefined */
export function externId(account: GoogleAccount): string | undefined {
  const ids = (account.externalIds ?? []) as admin_directory_v1.Schema$UserExternalId[];
  return ids.find((id) => id.type === 'organization')?.value ?? undefined;
}

/**
 * Interface naar de Google Workspace Admin SDK (Directory API) voor het beheren van accounts.
 *
 * Vereist dat het service account domain-wide delegation heeft voor de scope
 * https://www.googleapis.com/auth/admin.directory.user en
 * https://www.googleapis.com/auth/admin.directory.group, en dat GOOGLE_DIRECTORY_ADMIN
 * (default: GOOGLE_ADMIN_EMAIL) een Workspace beheerder is. Voor de licenties (GOOGLE_LICENTIE_SKU) is ook de scope
 * https://www.googleapis.com/auth/apps.licensing nodig.
 */
@Injectable()
export class GoogleAccountService {
  private readonly logger = new Logger(GoogleAccountService.name);
  private readonly credentials: GoogleServiceAccount | undefined = laadGoogleCredentials();
  private directory?: admin_directory_v1.Admin;
  private licensing?: licensing_v1.Licensing;
  private groepenCache: { naam: string; email: string }[] = [];   // zie zoekGroepAdres
  private groepenOpgehaald = 0;

  constructor(private readonly configService: ConfigService) {}

  /** Account beheer staat alleen aan als GOOGLE_DOMAIN geconfigureerd is */
  isGeconfigureerd(): boolean {
    return !!this.configService.get<string>('GOOGLE_DOMAIN');
  }

  /** Organisatie-eenheid voor accounts zonder eigen OU: GOOGLE_ORG_UNIT (default '/') */
  standaardOrgUnit(): string {
    return this.configService.get<string>('GOOGLE_ORG_UNIT') || '/';
  }

  /** Volledig e-mailadres (primaryEmail) voor een gebruikersnaam */
  emailAdres(gebruikersnaam: string): string {
    const domein = this.configService.getOrThrow<string>('GOOGLE_DOMAIN');
    return `${gebruikersnaam.trim().toLowerCase()}@${domein}`;
  }

  /** Haalt een account op, of null als het niet bestaat */
  async getGoogleAccount(gebruikersnaam: string): Promise<GoogleAccount | null> {
    const email = this.emailAdres(gebruikersnaam);
    try {
      const res = await this.getDirectoryApi().users.get({ userKey: email });
      return res.data;
    } catch (err: any) {
      if (err?.code === 404 || err?.response?.status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Maakt een nieuw account aan in de OU uit de gegevens, anders in GOOGLE_ORG_UNIT. De API eist een wachtwoord;
   * het account krijgt een willekeurig wachtwoord dat het lid niet gebruikt.
   */
  async maakGoogleAccount(gegevens: GoogleAccountGegevens): Promise<GoogleAccount> {
    const email = this.emailAdres(gegevens.gebruikersnaam);

    const requestBody: admin_directory_v1.Schema$User = {
      primaryEmail: email,
      name: { givenName: gegevens.voornaam, familyName: gegevens.achternaam },
      password: randomBytes(18).toString('base64'),
      changePasswordAtNextLogin: true,
      orgUnitPath: gegevens.orgUnit || this.standaardOrgUnit(),
      recoveryEmail: gegevens.herstelEmail || undefined,
      recoveryPhone: gegevens.herstelTelefoon || undefined,
      externalIds: externalIds(gegevens.externId),
    };

    this.logger.log(`Aanmaken Google account ${email}`);
    const res = await this.getDirectoryApi().users.insert({ requestBody });
    return res.data;
  }

  /**
   * Wijzigt een bestaand account. `gebruikersnaam` is de huidige gebruikersnaam; als
   * `gegevens.gebruikersnaam` afwijkt wordt het account hernoemd (oude adres blijft als alias).
   */
  async wijzigGoogleAccount(gebruikersnaam: string, gegevens: Partial<GoogleAccountGegevens> & { geblokkeerd?: boolean }): Promise<GoogleAccount> {
    const email = this.emailAdres(gebruikersnaam);
    const requestBody: admin_directory_v1.Schema$User = {};

    if (gegevens.gebruikersnaam && this.emailAdres(gegevens.gebruikersnaam) !== email) {
      requestBody.primaryEmail = this.emailAdres(gegevens.gebruikersnaam);
    }
    if (gegevens.voornaam !== undefined || gegevens.achternaam !== undefined) {
      requestBody.name = { givenName: gegevens.voornaam, familyName: gegevens.achternaam };
    }
    if (gegevens.herstelEmail !== undefined) {
      requestBody.recoveryEmail = gegevens.herstelEmail;
    }
    if (gegevens.herstelTelefoon !== undefined) {
      requestBody.recoveryPhone = gegevens.herstelTelefoon;
    }
    if (gegevens.orgUnit !== undefined) {
      requestBody.orgUnitPath = gegevens.orgUnit;
    }
    if (gegevens.externId !== undefined) {
      // een nieuw extern ID betekent een ander lid: de avatar marker vervalt, de foto wordt opnieuw bepaald
      requestBody.externalIds = externalIds(gegevens.externId);
    }
    if (gegevens.geblokkeerd !== undefined) {
      requestBody.suspended = gegevens.geblokkeerd;
    }

    this.logger.log(`Wijzigen Google account ${email} — velden: ${Object.keys(requestBody).join(', ')}`);
    const res = await this.getDirectoryApi().users.update({ userKey: email, requestBody });
    return res.data;
  }

  /**
   * Zet de profielfoto van het account. Google accepteert JPEG, PNG, GIF en BMP en verwacht de
   * afbeelding als web-safe base64.
   */
  async zetFoto(gebruikersnaam: string, afbeelding: Buffer, mimeType: string): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    this.logger.log(`Profielfoto zetten voor ${email} (${mimeType}, ${afbeelding.length} bytes)`);
    const photoData = afbeelding.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    await this.getDirectoryApi().users.photos.update({ userKey: email, requestBody: { photoData, mimeType } });
  }

  /** Verwijdert de profielfoto van het account. Had het geen foto, dan gebeurt er niets. */
  async verwijderFoto(gebruikersnaam: string): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    this.logger.log(`Profielfoto verwijderen voor ${email}`);
    try {
      await this.getDirectoryApi().users.photos.delete({ userKey: email });
    } catch (err: any) {
      if ((err?.code ?? err?.response?.status) === 404) return;
      throw err;
    }
  }

  /**
   * Legt vast van welke AVATAR url de profielfoto komt (of wist dat), zonder de andere externalIds
   * (bv. het extern ID van het lid) aan te raken.
   */
  async zetAvatarMarker(gebruikersnaam: string, account: GoogleAccount, avatarUrl: string | undefined): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    const ids = ((account.externalIds ?? []) as admin_directory_v1.Schema$UserExternalId[])
      .filter((id) => !(id.type === 'custom' && id.customType === AVATAR_MARKER));
    if (avatarUrl) ids.push({ type: 'custom', customType: AVATAR_MARKER, value: avatarUrl });
    await this.getDirectoryApi().users.update({ userKey: email, requestBody: { externalIds: ids } });
  }

  /** Alle accounts in GOOGLE_DOMAIN met een extern ID (Helios database ID) */
  async getAccountsMetExternId(): Promise<GoogleAccount[]> {
    const domein = this.configService.getOrThrow<string>('GOOGLE_DOMAIN');
    const accounts: GoogleAccount[] = [];
    let pageToken: string | undefined;

    do {
      const res = await this.getDirectoryApi().users.list({
        domain: domein,
        maxResults: 500,
        pageToken,
        fields: 'nextPageToken,users(primaryEmail,externalIds,isAdmin,isDelegatedAdmin)',
      });
      for (const u of res.data.users ?? []) {
        if (externId(u)) accounts.push(u);
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return accounts;
  }

  /** Verwijdert het account. Google bewaart het nog 20 dagen; daarna is het definitief weg. */
  async verwijderGoogleAccount(gebruikersnaam: string): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    this.logger.log(`Verwijderen Google account ${email}`);
    await this.getDirectoryApi().users.delete({ userKey: email });
  }

  // ---------------------------------------------------------------------------
  // Groepen
  // ---------------------------------------------------------------------------

  /** Volledig e-mailadres van een groep, bv. 'leden' → 'leden@<GOOGLE_DOMAIN>' */
  groepAdres(groep: string): string {
    return groep.includes('@') ? groep.toLowerCase() : this.emailAdres(groep);
  }

  /**
   * E-mailadres van de groep met deze naam (hoofdletters maken niet uit), of null als die niet bestaat.
   * De lijst met groepen wordt een uur bewaard; een onbekende naam wordt altijd opnieuw opgezocht.
   */
  async zoekGroepAdres(naam: string): Promise<string | null> {
    const zoek = () => this.groepenCache.filter((g) => g.naam === naam.trim().toLowerCase());

    let gevonden = zoek();
    if (gevonden.length === 0 || Date.now() - this.groepenOpgehaald > GROEPEN_CACHE_MS) {
      this.groepenCache = await this.getAlleGroepen();
      this.groepenOpgehaald = Date.now();
      gevonden = zoek();
    }

    if (gevonden.length > 1) {
      throw new Error(`Meerdere Google groepen met de naam "${naam}": ${gevonden.map((g) => g.email).join(', ')}`);
    }
    return gevonden[0]?.email ?? null;
  }

  /** Alle groepen in GOOGLE_DOMAIN, naam en e-mailadres in kleine letters */
  private async getAlleGroepen(): Promise<{ naam: string; email: string }[]> {
    const groepen: { naam: string; email: string }[] = [];
    const domain = this.emailAdres('x').split('@')[1];
    let pageToken: string | undefined;

    do {
      const res = await this.getDirectoryApi().groups.list({ domain, pageToken, maxResults: 200 });
      for (const g of res.data.groups ?? []) {
        if (g.email && g.name) groepen.push({ naam: g.name.trim().toLowerCase(), email: g.email.toLowerCase() });
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return groepen;
  }

  /** E-mailadressen van alle groepen waar het account direct lid van is */
  async getGroepen(gebruikersnaam: string): Promise<string[]> {
    const email = this.emailAdres(gebruikersnaam);
    const groepen: string[] = [];
    let pageToken: string | undefined;

    do {
      const res = await this.getDirectoryApi().groups.list({ userKey: email, pageToken });
      for (const g of res.data.groups ?? []) {
        if (g.email) groepen.push(g.email.toLowerCase());
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return groepen;
  }

  /** Directe leden van een groep (e-mailadres in kleine letters en type: USER, GROUP of CUSTOMER) */
  async getGroepLeden(groep: string): Promise<{ email: string; type: string }[]> {
    const groepEmail = this.groepAdres(groep);
    const leden: { email: string; type: string }[] = [];
    let pageToken: string | undefined;

    do {
      const res = await this.getDirectoryApi().members.list({ groupKey: groepEmail, pageToken, maxResults: 200 });
      for (const m of res.data.members ?? []) {
        if (m.email) leden.push({ email: m.email.toLowerCase(), type: m.type ?? 'USER' });
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return leden;
  }

  /** Voegt het account toe aan een groep. Is het al lid, dan gebeurt er niets. */
  async voegToeAanGroep(gebruikersnaam: string, groep: string): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    const groepEmail = this.groepAdres(groep);
    this.logger.log(`Toevoegen ${email} aan groep ${groepEmail}`);

    // Een net aangemaakt account is niet altijd direct bekend bij de groepen API → enkele pogingen
    for (let poging = 1; ; poging++) {
      try {
        await this.getDirectoryApi().members.insert({
          groupKey: groepEmail,
          requestBody: { email, role: 'MEMBER' },
        });
        return;
      } catch (err: any) {
        const status = err?.code ?? err?.response?.status;
        if (status === 409) {
          this.logger.debug(`${email} is al lid van ${groepEmail}`);
          return;
        }
        if (status === 404 && poging < 4) {
          await new Promise((resolve) => setTimeout(resolve, 5000 * poging));
          continue;
        }
        throw err;
      }
    }
  }

  /** Haalt het account uit een groep. Was het geen lid, dan gebeurt er niets. */
  async verwijderUitGroep(gebruikersnaam: string, groep: string): Promise<void> {
    const email = this.emailAdres(gebruikersnaam);
    const groepEmail = this.groepAdres(groep);
    this.logger.log(`Verwijderen ${email} uit groep ${groepEmail}`);

    try {
      await this.getDirectoryApi().members.delete({ groupKey: groepEmail, memberKey: email });
    } catch (err: any) {
      if ((err?.code ?? err?.response?.status) === 404) {
        this.logger.debug(`${email} was geen lid van ${groepEmail}`);
        return;
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Licenties
  // ---------------------------------------------------------------------------

  /** Licenties worden alleen beheerd als GOOGLE_LICENTIE_SKU gezet is, anders blijven ze zoals ze zijn */
  beheertLicenties(): boolean {
    return !!this.configService.get<string>('GOOGLE_LICENTIE_SKU');
  }

  /** Heeft het account de licentie uit GOOGLE_LICENTIE_SKU? */
  async heeftLicentie(gebruikersnaam: string): Promise<boolean> {
    try {
      await this.getLicensingApi().licenseAssignments.get({ ...this.licentie(), userId: this.emailAdres(gebruikersnaam) });
      return true;
    } catch (err: any) {
      if ((err?.code ?? err?.response?.status) === 404) return false;
      throw err;
    }
  }

  /** Kent de licentie toe. Had het account hem al, dan gebeurt er niets. */
  async geefLicentie(gebruikersnaam: string): Promise<void> {
    const userId = this.emailAdres(gebruikersnaam);
    this.logger.log(`Licentie toekennen aan ${userId}`);
    await this.getLicensingApi().licenseAssignments.insert({ ...this.licentie(), requestBody: { userId } });
  }

  /** Trekt de licentie in. Het account blijft bestaan, dus het lid kan blijven inloggen op Helios. */
  async trekLicentieIn(gebruikersnaam: string): Promise<void> {
    const userId = this.emailAdres(gebruikersnaam);
    this.logger.log(`Licentie intrekken van ${userId}`);
    await this.getLicensingApi().licenseAssignments.delete({ ...this.licentie(), userId });
  }

  private licentie(): { productId: string; skuId: string } {
    return {
      productId: this.configService.get<string>('GOOGLE_LICENTIE_PRODUCT') || 'Google-Apps',
      skuId: this.configService.getOrThrow<string>('GOOGLE_LICENTIE_SKU'),
    };
  }

  /** Licensing API client. Eigen client, zodat de accounts blijven werken als de scope voor licenties ontbreekt */
  private getLicensingApi(): licensing_v1.Licensing {
    if (!this.licensing) {
      const authClient = maakGoogleAuthClient(
        this.credentials,
        ['https://www.googleapis.com/auth/apps.licensing'],
        this.configService.get<string>('GOOGLE_DIRECTORY_ADMIN') || this.configService.get<string>('GOOGLE_ADMIN_EMAIL'),
      );
      this.licensing = google.licensing({ version: 'v1', auth: authClient });
    }
    return this.licensing;
  }

  /** Directory API client, lazy aangemaakt zodat de app ook zonder credentials kan starten */
  private getDirectoryApi(): admin_directory_v1.Admin {
    if (!this.directory) {
      const authClient = maakGoogleAuthClient(
        this.credentials,
        [
          'https://www.googleapis.com/auth/admin.directory.user',
          'https://www.googleapis.com/auth/admin.directory.group',
        ],
        this.configService.get<string>('GOOGLE_DIRECTORY_ADMIN') || this.configService.get<string>('GOOGLE_ADMIN_EMAIL'),
      );
      this.directory = google.admin({ version: 'directory_v1', auth: authClient });
    }
    return this.directory;
  }
}
