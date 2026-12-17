import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { registreerControle, verwijderControle } from '../../mqtt/gezondheid';
import { ApiService } from './api.service';

/** Response van Helios.js Login/Login en Login/refresh; het refresh token komt als cookie mee (zie ApiService) */
interface LoginResponse {
  Authentication: { AccessToken: string; ExpiresInMs: number };
}

const VERNIEUW_CRON = '0 */10 * * * *';   // access token vernieuwen (access token 1 uur geldig, refresh token 30 dagen)
const BEWAAK_CRON = '30 * * * * *';      // iedere minuut, op seconde 30 (niet tegelijk met heartbeat en vernieuwen)
const GEZONDHEID_HELIOS = 'helios';      // naam van de gezondheidscontrole

// De koppeling kan niet zonder sessie met Helios.js en blijft daarom altijd ingelogd
//  - bij het opstarten van de applicatie inloggen met inlognaam en wachtwoord (Basic authentication, Login/Login)
//  - iedere 10 minuten het access token vernieuwen met het refresh token (Login/refresh, zie vernieuwSessie)
//  - is er toch geen sessie (inloggen mislukt, token verlopen), dan iedere minuut opnieuw proberen (bewaakSessie)
//  - krijgt een aanroep toch een 401, dan vernieuwt de ApiService het token en probeert het opnieuw
//  - alleen als vernieuwen niet lukt (bv. refresh token verlopen of Helios.js herstart) opnieuw inloggen
// Zonder sessie is de applicatie niet gezond: heartbeat STATUS_GOED onwaar en GET /Health 503 (zie gezondheid.ts).
// Iedere login maakt in Helios.js een nieuw refresh token record aan, daarom niet onnodig inloggen.
@Injectable()
export class LoginService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(LoginService.name);
  private loginBezig: Promise<void> | null = null;   // gelijktijdige login-aanroepen delen één poging

  constructor(private readonly api: ApiService) {
    this.api.setHerlogin(() => this.login().then(() => true, () => false));
  }

  // Zorg dat er een sessie is: alleen inloggen als we nog niet ingelogd zijn, anders de sessie hergebruiken.
  // Een verlopen token wordt door de ApiService zelf hersteld (vernieuwen of opnieuw inloggen).
  async zorgVoorSessie(): Promise<void> {
    if (this.isIngelogd()) {
      return;
    }
    await this.login();
  }

  // Volledig inloggen met inlognaam en wachtwoord, gooit een fout als dat niet lukt
  login(): Promise<void> {
    if (!this.loginBezig) {
      this.loginBezig = this.inloggenHelios().finally(() => (this.loginBezig = null));
    }
    return this.loginBezig;
  }

  private async inloggenHelios(): Promise<void> {
    // account van deze koppeling (rol Systeem koppeling), HELIOS_USERNAME en HELIOS_PASSWORD in .env
    const username = process.env.HELIOS_USERNAME;
    const password = process.env.HELIOS_PASSWORD;
    if (!username || !password) {
      throw new Error('HELIOS_USERNAME of HELIOS_PASSWORD niet gezet');
    }

    const headers = new Headers({
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    });

    try {
      // Helios.js: lokaal inloggen (Basic auth), het systeem account mag niet met Google hoeven inloggen
      const login = await this.api.get<LoginResponse>('Login/Login', undefined, headers);
      if (!login?.Authentication?.AccessToken) {
        throw new Error('Helios Login/Login gaf geen access token, is url een Helios.js api?');
      }
      this.api.setBearerToken(login.Authentication.AccessToken);
      this.logger.verbose('Ingelogd bij Helios');
    } catch (err) {
      this.api.setBearerToken();
      this.logger.error(`Inloggen bij Helios mislukt: ${err?.message ?? err}`);
      throw err;
    }
  }

  // Bij het opstarten van de applicatie inloggen, zonder het opstarten op te houden. Lukt het niet, dan probeert
  // bewaakSessie het iedere minuut opnieuw. Vanaf nu telt de sessie mee voor de gezondheid (heartbeat, GET /Health)
  onApplicationBootstrap(): void {
    registreerControle(GEZONDHEID_HELIOS, () => (this.isIngelogd() ? null : 'Geen sessie met Helios'));
    void this.vernieuwSessie();
  }

  onApplicationShutdown(): void {
    verwijderControle(GEZONDHEID_HELIOS);
  }

  // Houd de sessie in leven: het access token vernieuwen met het refresh token (Login/refresh). Lukt dat niet (nog
  // geen refresh token, refresh token verlopen of ingetrokken, Helios.js herstart), dan opnieuw inloggen.
  @Cron(VERNIEUW_CRON, { name: 'helios-sessie' })
  async vernieuwSessie(): Promise<boolean> {
    if (await this.api.vernieuwToken()) {
      return true;
    }
    try {
      await this.login();
      return true;
    } catch {
      return false;   // al gelogd in inloggenHelios
    }
  }

  // Geen sessie met Helios (inloggen mislukt, token verlopen)? Dan niet wachten op de volgende vernieuwSessie maar
  // meteen herstellen: zonder Helios kan de koppeling niets
  @Cron(BEWAAK_CRON, { name: 'helios-sessie-bewaken' })
  async bewaakSessie(): Promise<void> {
    if (!this.isIngelogd()) {
      await this.vernieuwSessie();
    }
  }

  // ingelogd = we hebben een access token dat nog niet verlopen is. Helios.js kan het toch weigeren (401),
  // dan herstelt de ApiService de sessie
  isIngelogd(): boolean {
    return this.api.hasBearerToken();
  }
}
