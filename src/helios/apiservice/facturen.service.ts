import { Injectable } from '@nestjs/common';
import { ApiService } from './api.service';

// slaat het factuurnummer van e-Boekhouden op in Helios.js. Helios.js wijst het record aan met de GUID
@Injectable()
export class FacturenService {
  constructor(private readonly api: ApiService) {}

  // contributie: oper_facturen.FACTUUR_NUMMER (oper_facturen heeft geen EXT_REF)
  async saveFactuurNummer(guid: string, factuurNummer: string): Promise<void> {
    await this.api.put('Facturen/SaveObject', { GUID: guid, FACTUUR_NUMMER: factuurNummer });
  }

  // DDWV: oper_transacties.EXT_REF. Een transactie met EXT_REF
  // wordt door Helios.js niet nog eens gefactureerd
  async saveTransactieExtRef(guid: string, factuurNummer: string): Promise<void> {
    await this.api.put('Transacties/SaveObject', { GUID: guid, EXT_REF: factuurNummer });
  }
}
