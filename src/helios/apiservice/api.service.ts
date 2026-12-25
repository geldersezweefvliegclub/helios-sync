import { Injectable, Logger } from '@nestjs/common';

const TOKEN_MARGE_MS = 30_000;   // token 30 seconden voor het verlopen al als verlopen beschouwen

// Verloopmoment (ms) uit de exp claim van een JWT, null als het token geen leesbare exp heeft
function leesVerloopmoment(token: string): number | null {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

@Injectable()
export class ApiService {
  private readonly logger = new Logger(ApiService.name);
  private readonly baseUrl: string;
  private bearerToken: string | null = null;
  private tokenVerlooptOp: number | null = null;   // verloopmoment van het access token (ms), uit de JWT

  // inloggen (LoginService), wordt door de LoginService geregistreerd
  private herlogin: (() => Promise<boolean>) | null = null;

  // lopend herstel van de sessie, gedeeld door gelijktijdige aanroepen die allemaal een 401 kregen
  private herstel: Promise<boolean> | null = null;

  constructor() {
    // url van de Helios.js api (HELIOS_URL in .env)
    const url = process.env.HELIOS_URL;
    if (!url) {
      throw new Error('HELIOS_URL niet gezet');
    }
    this.baseUrl = url.endsWith('/') ? url : `${url}/`;
  }

  // opslaan van het token dat we met inloggen hebben verkregen, zonder token het token vergeten
  setBearerToken(token?: string): void {
    this.zetToken(token);
  }

  // Hebben we een access token dat nog niet verlopen is? Een verlopen token wordt hier vergeten.
  hasBearerToken(): boolean {
    this.tokenVerlopen();
    return !!this.bearerToken;
  }

  // Is het token verlopen (of verloopt het binnen TOKEN_MARGE_MS)? Dan het token vergeten en true teruggeven.
  private tokenVerlopen(): boolean {
    if (!this.bearerToken || this.tokenVerlooptOp === null || Date.now() < this.tokenVerlooptOp - TOKEN_MARGE_MS) {
      return false;
    }
    this.bearerToken = null;
    this.tokenVerlooptOp = null;
    this.logger.verbose('Access token verlopen');
    return true;
  }

  // Token opslaan, met het verloopmoment uit de exp claim van de JWT (Helios.js tekent hem, wij lezen hem alleen)
  private zetToken(token?: string): void {
    this.bearerToken = token || null;
    this.tokenVerlooptOp = token ? leesVerloopmoment(token) : null;
  }

  setHerlogin(herlogin: () => Promise<boolean>): void {
    this.herlogin = herlogin;
  }

  // Het access token is verlopen of ongeldig (401): opnieuw inloggen. Gelijktijdige aanroepen delen één poging.
  private herstelSessie(): Promise<boolean> {
    if (!this.herstel) {
      this.herstel = (async () => {
        this.logger.warn('Helios-sessie verlopen, opnieuw inloggen...');
        return this.herlogin ? await this.herlogin() : false;
      })().finally(() => (this.herstel = null));
    }
    return this.herstel;
  }

  // Verstuur het request met het bearer token. Krijgen we een 401 terwijl we ons eigen token meestuurden, dan de
  // sessie herstellen (opnieuw inloggen) en het request één keer opnieuw versturen. Niet voor de
  // Login/ endpoints zelf: daar hoort geen token bij.
  private async verstuur(path: string, url: URL, method: string, headers: Headers, body?: string): Promise<Response> {
    const loginUrl = path.toLowerCase().startsWith('login/');
    // verlopen token (of herstel al bezig): eerst de sessie herstellen (opnieuw inloggen), scheelt een 401
    if (!headers.has('Authorization') && !loginUrl && (this.tokenVerlopen() || this.herstel)) {
      await this.herstelSessie();
    }
    const eigenBearer = !loginUrl && !headers.has('Authorization') && !!this.bearerToken;
    const verstuurdToken = this.bearerToken;
    if (eigenBearer) {
      headers.set('Authorization', `Bearer ${this.bearerToken}`);
    } else if (!headers.has('Authorization') && !loginUrl) {
      this.logger.warn(`Niet ingelogd, ${method} ${path}`);
    }

    this.logger.debug(`${method} ${url}`);
    let response = await fetch(url, { method, headers, body });

    // is het token intussen al vernieuwd (door een gelijktijdige aanroep), dan direct opnieuw proberen
    if (response.status === 401 && eigenBearer && !loginUrl &&
        (this.bearerToken !== verstuurdToken || await this.herstelSessie())) {
      headers.set('Authorization', `Bearer ${this.bearerToken}`);
      response = await fetch(url, { method, headers, body });
    }
    return response;
  }

  async get<T>(path: string, params?: Record<string, string>, headers?: Headers): Promise<T> {
    const url = new URL(path, this.baseUrl);
    if (params) {
      Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    }
    const response = await this.verstuur(path, url, 'GET', headers ?? new Headers());
    if (!response.ok) {
      throw new Error(`Helios GET ${path} mislukt: ${response.status}`);
    }
    return response.json() as Promise<T>;
  }

  async post(path: string, body: unknown): Promise<Response> {
    const response = await this.verstuur(path, new URL(path, this.baseUrl), 'POST', this.jsonHeaders(), JSON.stringify(body));
    if (!response.ok) {
      throw new Error(`Helios POST ${path} mislukt: ${response.status}`);
    }
    return response;
  }

  async put(path: string, body: unknown): Promise<Response> {
    const response = await this.verstuur(path, new URL(path, this.baseUrl), 'PUT', this.jsonHeaders(), JSON.stringify(body));
    if (!response.ok) {
      throw new Error(`Helios PUT ${path} mislukt: ${response.status}`);
    }
    return response;
  }

  private jsonHeaders(): Headers {
    return new Headers({ 'Content-Type': 'application/json' });
  }
}
