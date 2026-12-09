import { Injectable, Logger } from '@nestjs/common';
import { ApiService } from './api.service';

/** Response van Helios.js Login/Login */
interface LoginResponse {
  Authentication: { AccessToken: string; ExpiresInMs: number };
  Refresh: { AccessToken: string; ExpiresInMs: number };
}

@Injectable()
export class LoginService {
  private readonly logger = new Logger(LoginService.name);

  constructor(private readonly api: ApiService) {}

  async login(): Promise<void> {
    // account van deze koppeling (rol Systeem koppeling), HELIOS_USERNAME en HELIOS_PASSWORD in .env
    const username = process.env.HELIOS_USERNAME;
    const password = process.env.HELIOS_PASSWORD;
    if (!username || !password) {
      throw new Error('HELIOS_USERNAME of HELIOS_PASSWORD niet gezet');
    }

    const headers = new Headers({
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    });

    // Helios.js: lokaal inloggen (Basic auth), het systeem account mag niet met Google hoeven inloggen
    const login = await this.api.get<LoginResponse>('Login/Login', undefined, headers);
    if (!login?.Authentication?.AccessToken) {
      throw new Error('Helios Login/Login gaf geen access token, is url een Helios.js api?');
    }
    this.api.setBearerToken(login.Authentication.AccessToken);
    this.logger.verbose('Ingelogd bij Helios');
  }
}