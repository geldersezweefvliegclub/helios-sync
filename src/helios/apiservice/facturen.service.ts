import { Injectable, Logger } from '@nestjs/common';
import { ApiService } from './api.service';

const MAX_BETAAL_URL = 500;   // BETAAL_URL is VARCHAR(500) in oper_transacties

// slaat het factuurnummer van e-Boekhouden op in Helios.js. Helios.js wijst het record aan met de GUID
@Injectable()
export class FacturenService {
  private readonly logger = new Logger(FacturenService.name);

  constructor(private readonly api: ApiService) {}

  // contributie: oper_facturen.FACTUUR_NUMMER (oper_facturen heeft geen EXT_REF)
  async saveFactuurNummer(guid: string, factuurNummer: string): Promise<void> {
    await this.api.put('Facturen/SaveObject', { GUID: guid, FACTUUR_NUMMER: factuurNummer });
  }

  // DDWV: het factuurnummer in oper_transacties.EXT_REF en de link naar de factuur (pdf) in BETAAL_URL. Een transactie
  // met EXT_REF wordt door Helios.js niet nog eens gefactureerd. helios2email zet de link in het bericht aan het lid.
  // Een ontbrekende of te lange link houdt het opslaan van het factuurnummer niet tegen
  async saveTransactieFactuur(guid: string, factuurNummer: string, factuurUrl?: string): Promise<void> {
    const url = factuurUrl && factuurUrl.length <= MAX_BETAAL_URL ? factuurUrl : undefined;
    if (!url) {
      this.logger.warn(`Factuur ${factuurNummer}: ${factuurUrl ? `link is langer dan ${MAX_BETAAL_URL} tekens` : 'geen link van e-Boekhouden'}, BETAAL_URL niet gezet`);
    }
    await this.api.put('Transacties/SaveObject', { GUID: guid, EXT_REF: factuurNummer, ...(url ? { BETAAL_URL: url } : {}) });
  }
}
