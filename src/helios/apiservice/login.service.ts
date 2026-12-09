import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiService } from './api.service';

/** Response van Helios.js Login/Login en Login/refresh; het refresh token komt als cookie mee (zie ApiService) */
interface LoginResponse {
  Authentication: { AccessToken: string; ExpiresInMs: number };
}

// De koppeling blijft ingelogd bij Helios.js, net als de starttoren (Pegasus):
//  - de eerste job logt in met inlognaam en wachtwoord (Basic authentication, Login/Login), volgende jobs
//    hergebruiken die sessie (zorgVoorSessie)
//  - iedere 10 minuten wordt het access token vernieuwd met het refresh token (Login/refresh, zie vernieuwSessie)
//  - krijgt een aanroep toch een 401, dan vernieuwt de ApiService het token en probeert het opnieuw
//  - alleen als vernieuwen niet lukt (bv. refresh token verlopen of Helios.js herstart) opnieuw inloggen
@Injectable()
export class LoginService {
  private readonly logger = new Logger(LoginService.name);
  private isLoggedIn = false;
  private loginBezig: Promise<void> | null = null;   // gelijktijdige login-aanroepen delen één poging

  constructor(private readonly api: ApiService) {
    this.api.setHerlogin(() => this.login().then(() => true, () => false));
  }

  // Zorg dat er een sessie is: alleen inloggen als we nog niet ingelogd zijn, anders de sessie hergebruiken.
  // Een verlopen token wordt door de ApiService zelf hersteld (vernieuwen of opnieuw inloggen).
  async zorgVoorSessie(): Promise<void> {
    if (this.isLoggedIn && this.api.hasBearerToken()) {
      return;
    }
    await this.login();
  }

  // Volledig inloggen met inlognaam en wachtwoord, gooit een fout als dat niet lukt
  login(): Promise<void> {
    if (!this.loginBezig) {
      this.loginBezig = this.doeLogin().finally(() => (this.loginBezig = null));
    }
    return this.loginBezig;
  }

  private async doeLogin(): Promise<void> {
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
      this.isLoggedIn = true;
      this.logger.verbose('Ingelogd bij Helios');
    } catch (err) {
      this.api.setBearerToken();
      this.isLoggedIn = false;
      this.logger.error(`Inloggen bij Helios mislukt: ${err?.message ?? err}`);
      throw err;
    }
  }

  // Houd de sessie in leven: iedere 10 minuten het access token vernieuwen met het refresh token. Lukt dat niet,
  // dan opnieuw inloggen. Zijn we (nog) niet ingelogd, dan niets doen; de volgende job logt dan zelf in.
  @Cron(CronExpression.EVERY_10_MINUTES)
  async vernieuwSessie(): Promise<boolean> {
    if (!this.isLoggedIn) {
      return false;
    }
    if (await this.api.vernieuwToken()) {
      return true;
    }
    this.logger.warn('Token vernieuwen mislukt, opnieuw inloggen');
    try {
      await this.login();
      return true;
    } catch {
      return false;   // al gelogd in doeLogin
    }
  }

  isIngelogd(): boolean {
    return this.isLoggedIn;
  }
}
