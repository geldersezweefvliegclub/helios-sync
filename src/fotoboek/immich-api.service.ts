import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { AlbumLid, AlbumRol } from './fotoboek.albums';
import { Avatar } from '../helios/helios.avatar';

// gebruiker zoals de admin API van Immich hem teruggeeft (UserAdminResponseDto, alleen de velden die we gebruiken)
export interface ImmichGebruiker {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  status: 'active' | 'removing' | 'deleted' | string;
  deletedAt: string | null;   // gezet bij een soft delete, de gebruiker kan dan nog hersteld worden
  profileImagePath: string;   // leeg als de gebruiker geen profielfoto heeft
  profileChangedAt: string;   // laatste wijziging van de profielfoto (bij een nieuwe gebruiker: het aanmaken)
}

// album zoals de API van Immich het teruggeeft (AlbumResponseDto, alleen de velden die we gebruiken). Sinds Immich 3
// is er geen ownerId meer: de eigenaar staat in albumUsers met de rol owner
export interface ImmichAlbum {
  id: string;
  albumName: string;
  albumUsers: { user: { id: string; email: string }; role: AlbumRol | 'owner' }[];
}

// opslaglimiet van een nieuwe gebruiker. Immich rekent in GiB (1024³), net als het veld op de beheerpagina
const QUOTA_GB = Number(process.env.FOTOBOEK_QUOTA_GB ?? 20);

// wachttijden (ms) voor het opnieuw proberen van een GET als de verbinding wegvalt
const RETRY_WACHTTIJDEN = [250, 1000];

/**
 * Toegang tot de REST API van het fotoboek (Immich). De koppeling logt in met een beheerdersaccount
 * (IMMICH_USERNAME / IMMICH_PASSWORD) en gebruikt het access token als Bearer token. Geeft de API een
 * 401, dan wordt één keer opnieuw ingelogd.
 */
@Injectable()
export class ImmichApiService {
  private readonly logger = new Logger(ImmichApiService.name);
  private accessToken: string | null = null;
  private eigenUserId: string | null = null;   // id van het account van de koppeling, eigenaar van de gedeelde albums

  constructor(private readonly config: ConfigService) {}

  // zonder wachtwoord staat de fotoboek koppeling uit
  isGeconfigureerd(): boolean {
    return !!this.config.get<string>('IMMICH_USERNAME') && !!this.config.get<string>('IMMICH_PASSWORD');
  }

  private get baseUrl(): string {
    const url = this.config.getOrThrow<string>('IMMICH_URL');
    return (url.endsWith('/') ? url.slice(0, -1) : url) + '/api';
  }

  private async login(): Promise<string> {
    this.logger.debug('Inloggen bij het fotoboek');
    const response = await fetch(`${this.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: this.config.getOrThrow<string>('IMMICH_USERNAME'),
        password: this.config.getOrThrow<string>('IMMICH_PASSWORD'),
      }),
    });

    if (!response.ok) {
      throw new Error(`Inloggen fotoboek mislukt ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as { accessToken: string; userId: string; isAdmin: boolean };
    if (!data.isAdmin) throw new Error(`Account ${this.config.get('IMMICH_USERNAME')} is geen beheerder in het fotoboek`);

    this.accessToken = data.accessToken;
    this.eigenUserId = data.userId;
    return this.accessToken;
  }

  private async request<T>(method: string, path: string, body?: unknown, opnieuw = true): Promise<T> {
    const token = this.accessToken ?? (await this.login());
    const url = `${this.baseUrl}${path}`;

    this.logger.debug(`${method} ${url}`);
    const response = await this.fetchMetRetry(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    // sessie verlopen of ingetrokken: één keer opnieuw inloggen
    if (response.status === 401 && opnieuw) {
      this.accessToken = null;
      return this.request<T>(method, path, body, false);
    }

    if (!response.ok) {
      throw new Error(`Fotoboek ${method} ${path} mislukt ${response.status}: ${await response.text()}`);
    }

    if (response.status === 204) return undefined as T;
    const tekst = await response.text();
    return (tekst ? JSON.parse(tekst) : undefined) as T;
  }

  // alleen een GET wordt opnieuw geprobeerd; bij een POST of PUT is niet bekend of die al verwerkt is
  private async fetchMetRetry(url: string, init: RequestInit): Promise<Response> {
    for (let poging = 0; ; poging++) {
      try {
        return await fetch(url, init);
      } catch (err) {
        if (init.method !== 'GET' || poging >= RETRY_WACHTTIJDEN.length) throw err;
        const oorzaak = (err as { cause?: unknown }).cause ?? err;
        this.logger.warn(`GET ${url} verbinding mislukt (${oorzaak}), opnieuw proberen`);
        await new Promise((resolve) => setTimeout(resolve, RETRY_WACHTTIJDEN[poging]));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Gebruikers
  // ---------------------------------------------------------------------------

  /** Alle gebruikers, ook die met een soft delete (nog te herstellen) */
  async getGebruikers(): Promise<ImmichGebruiker[]> {
    return this.request<ImmichGebruiker[]>('GET', '/admin/users?withDeleted=true');
  }

  /** Gebruiker met dit e-mailadres (hoofdletters maken niet uit), of null */
  async zoekGebruiker(email: string): Promise<ImmichGebruiker | null> {
    const gezocht = email.toLowerCase();
    return (await this.getGebruikers()).find((g) => g.email.toLowerCase() === gezocht) ?? null;
  }

  /**
   * Maakt een gebruiker aan. Het wachtwoord is willekeurig en wordt nergens bewaard: het lid logt in met
   * Google (OAuth), Immich koppelt die login aan de gebruiker met hetzelfde e-mailadres.
   * De opslaglimiet (QUOTA_GB) wordt alleen hier gezet: een limiet die de beheerder daarna op de beheerpagina van
   * Immich aanpast, wordt door de koppeling niet overschreven.
   */
  async maakGebruiker(email: string, naam: string): Promise<ImmichGebruiker> {
    return this.request<ImmichGebruiker>('POST', '/admin/users', {
      email,
      name: naam,
      password: randomBytes(24).toString('base64'),
      shouldChangePassword: false,
      notify: false,
      quotaSizeInBytes: QUOTA_GB * 1024 ** 3,
    });
  }

  async wijzigGebruiker(id: string, wijzigingen: { email?: string; name?: string }): Promise<ImmichGebruiker> {
    return this.request<ImmichGebruiker>('PUT', `/admin/users/${id}`, wijzigingen);
  }

  /**
   * Soft delete: de gebruiker kan niet meer inloggen en wordt na de wachttijd van Immich (standaard 7 dagen)
   * definitief verwijderd. Tot die tijd kan herstelGebruiker hem terughalen, met zijn albums en foto's.
   */
  async verwijderGebruiker(id: string): Promise<void> {
    await this.request<unknown>('DELETE', `/admin/users/${id}`, { force: false });
  }

  async herstelGebruiker(id: string): Promise<ImmichGebruiker> {
    return this.request<ImmichGebruiker>('POST', `/admin/users/${id}/restore`);
  }

  /**
   * Zet de profielfoto van een gebruiker. Immich kent geen API waarmee een beheerder dat voor een ander doet: alleen
   * de gebruiker zelf kan zijn foto zetten. Daarom krijgt de gebruiker een nieuw willekeurig wachtwoord, logt de
   * koppeling daarmee als die gebruiker in, zet de foto en logt meteen weer uit. Het lid logt in met Google en
   * gebruikt het wachtwoord niet.
   */
  async zetProfielfoto(gebruiker: ImmichGebruiker, foto: Avatar): Promise<void> {
    const wachtwoord = randomBytes(24).toString('base64');
    await this.request<unknown>('PUT', `/admin/users/${gebruiker.id}`, { password: wachtwoord });

    const login = await fetch(`${this.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: gebruiker.email, password: wachtwoord }),
    });
    if (!login.ok) throw new Error(`Inloggen als ${gebruiker.email} mislukt ${login.status}: ${await login.text()}`);
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };

    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(foto.data)], { type: foto.mimeType }), `avatar${foto.extensie}`);
      const response = await fetch(`${this.baseUrl}/users/profile-image`, { method: 'POST', headers, body: form });
      if (!response.ok) throw new Error(`Profielfoto zetten voor ${gebruiker.email} mislukt ${response.status}: ${await response.text()}`);
    } finally {
      // de sessie van de gebruiker niet laten staan
      const logout = await fetch(`${this.baseUrl}/auth/logout`, { method: 'POST', headers }).catch((err) => err as Error);
      if (logout instanceof Error || !logout.ok) {
        this.logger.warn(`Uitloggen als ${gebruiker.email} mislukt: ${logout instanceof Error ? logout : logout.status}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Albums van het account van de koppeling
  // ---------------------------------------------------------------------------

  /** Alle albums waarvan het account van de koppeling eigenaar is, met hun leden */
  async getEigenAlbums(): Promise<ImmichAlbum[]> {
    const albums = await this.request<ImmichAlbum[]>('GET', '/albums?isOwned=true');   // logt zo nodig in, dat zet eigenUserId
    // isOwned filtert al, voor de zekerheid nog controleren dat de koppeling echt de eigenaar is
    return albums.filter((a) => a.albumUsers.some((au) => au.role === 'owner' && au.user.id === this.eigenUserId));
  }

  async maakAlbum(naam: string, leden: AlbumLid[]): Promise<ImmichAlbum> {
    return this.request<ImmichAlbum>('POST', '/albums', {
      albumName: naam,
      albumUsers: leden.map((l) => ({ userId: l.userId, role: l.rol })),
    });
  }

  async voegLedenToe(albumId: string, leden: AlbumLid[]): Promise<void> {
    if (leden.length === 0) return;
    await this.request<unknown>('PUT', `/albums/${albumId}/users`, {
      albumUsers: leden.map((l) => ({ userId: l.userId, role: l.rol })),
    });
  }

  async wijzigRol(albumId: string, userId: string, rol: AlbumRol): Promise<void> {
    await this.request<unknown>('PUT', `/albums/${albumId}/user/${userId}`, { role: rol });
  }

  async verwijderLid(albumId: string, userId: string): Promise<void> {
    await this.request<unknown>('DELETE', `/albums/${albumId}/user/${userId}`);
  }
}
