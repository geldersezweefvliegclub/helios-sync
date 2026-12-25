import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { registreerControle, verwijderControle } from '../../mqtt/gezondheid';
import { ApiService } from './api.service';
import { maakVerklaring } from './login-verklaring';

/** Response van Helios.js Login/Systeem */
interface LoginResponse {
  Authentication: { AccessToken: string; ExpiresInMs: number };
}

const VERNIEUW_CRON = '0 */10 * * * *';   // nieuw access token ophalen (een access token is 15 minuten geldig)
const BEWAAK_CRON = '30 * * * * *';      // iedere minuut, op seconde 30 (niet tegelijk met heartbeat en vernieuwen)
const GEZONDHEID_HELIOS = 'helios';      // naam van de gezondheidscontrole

// De koppeling kan niet zonder sessie met Helios.js en blijft daarom altijd ingelogd
//  - bij het opstarten van de applicatie inloggen met de sleutel van deze koppeling (Login/Systeem, zie login-verklaring.ts)
//  - iedere 10 minuten opnieuw inloggen, voordat het access token verloopt (zie vernieuwSessie)
//  - is er toch geen sessie (inloggen mislukt, token verlopen), dan iedere minuut opnieuw proberen (bewaakSessie)
//  - krijgt een aanroep toch een 401, dan logt de ApiService via ons opnieuw in en probeert het opnieuw
// Zonder sessie is de applicatie niet gezond: heartbeat STATUS_GOED onwaar en GET /Health 503 (zie gezondheid.ts).
@Injectable()
export class LoginService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(LoginService.name);
  private loginBezig: Promise<void> | null = null;   // gelijktijdige login-aanroepen delen één poging

  constructor(private readonly api: ApiService) {
    this.api.setHerlogin(() => this.login().then(() => true, () => false));
  }

  // Zorg dat er een sessie is: alleen inloggen als we nog niet ingelogd zijn, anders de sessie hergebruiken.
  // Een verlopen token wordt door de ApiService zelf hersteld (opnieuw inloggen).
  async zorgVoorSessie(): Promise<void> {
    if (this.isIngelogd()) {
      return;
    }
    await this.login();
  }

  // Inloggen met de sleutel van deze koppeling, gooit een fout als dat niet lukt
  login(): Promise<void> {
    if (!this.loginBezig) {
      this.loginBezig = this.inloggenHelios().finally(() => (this.loginBezig = null));
    }
    return this.loginBezig;
  }

  private async inloggenHelios(): Promise<void> {
    // account van deze koppeling (lidtype Systeem account) en het bestand met zijn privésleutel, in .env
    const username = process.env.HELIOS_USERNAME;
    const sleutelPath = process.env.HELIOS_SLEUTEL_PATH;

    try {
      if (!username || !sleutelPath) {
        throw new Error('HELIOS_USERNAME of HELIOS_SLEUTEL_PATH niet gezet');
      }
      const response = await this.api.post('Login/Systeem', { Verklaring: maakVerklaring(username, sleutelPath) });
      const login = (await response.json()) as LoginResponse;
      if (!login?.Authentication?.AccessToken) {
        throw new Error('Helios Login/Systeem gaf geen access token, is url een Helios.js api?');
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

  // Houd de sessie in leven: opnieuw inloggen voordat het access token verloopt. Helios.js geeft een koppeling geen
  // refresh token, iedere login met de sleutel geeft een nieuw access token.
  @Cron(VERNIEUW_CRON, { name: 'helios-sessie' })
  async vernieuwSessie(): Promise<boolean> {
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
