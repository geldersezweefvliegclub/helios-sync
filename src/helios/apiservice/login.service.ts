import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import { ApiService, HELIOS_CREDENTIAL_FILE } from './api.service';

interface HeliosConfig {
  url: string;
  username: string;
  password: string;
}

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
    const file = process.env.HELIOS_CREDENTIAL_FILE || HELIOS_CREDENTIAL_FILE;
    const config = fs.existsSync(file)
      ? (JSON.parse(fs.readFileSync(file, { encoding: 'utf8' })) as HeliosConfig)
      : undefined;

    if (!config) {
      throw new Error(`Helios credential file niet gevonden: ${file}`);
    }

    const headers = new Headers({
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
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