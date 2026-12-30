// Test dat een lid zonder recht op het fotoboek (bv. een DDWV vlieger) het fotoboek niet aanroept
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { FotoboekWorker } from '../src/fotoboek/fotoboek.worker';

const LID = 602;
const DDWV = 625;

/** Verwerkt één MQTT event; het fotoboek is onbereikbaar als `fout` waar is */
async function sync(type: string, voorType: number | null, naType: number, fout = false, verwijderd = false) {
  const acties: string[] = [];
  const mails: string[] = [];
  const lid = (LIDTYPE_ID: number) => ({ ID: 1, NAAM: 'Jan Jansen', GMAIL: 'jan', VERWIJDERD: false, LIDTYPE_ID });
  const api = {
    isGeconfigureerd: () => true,
    getGebruikers: async () => {
      acties.push('ophalen');
      if (fout) throw new TypeError('fetch failed');
      return [{ id: 'u1', email: 'jan@club.nl', name: 'Jan Jansen', isAdmin: false, deletedAt: null }];
    },
    getEigenAlbums: async () => [],
    verwijderGebruiker: async () => { acties.push('verwijder'); },
  };
  const accounts = { isGeconfigureerd: () => true, emailAdres: (n: string) => `${n}@club.nl` };
  const worker = new FotoboekWorker(api as never, { get: () => undefined } as never, accounts as never,
    { sendSyncError: async (titel: string) => { mails.push(titel); } } as never, {} as never, {} as never);
  await worker.onLidGewijzigd({ type, voor: voorType && lid(voorType), resultaat: { ...lid(naType), VERWIJDERD: verwijderd } } as never);
  return { acties, mails };
}

test('DDWV vlieger: geen aanroep en geen mail, ook als het fotoboek onbereikbaar is', async () => {
  assert.deepEqual(await sync('aanpassen', DDWV, DDWV, true), { acties: [], mails: [] });
  assert.deepEqual(await sync('toevoegen', null, DDWV, true), { acties: [], mails: [] });
});

test('lid wordt DDWV vlieger: gebruiker verwijderen', async () => {
  assert.deepEqual((await sync('aanpassen', LID, DDWV)).acties, ['ophalen', 'verwijder']);
});

test('verwijderd lid: gebruiker verwijderen', async () => {
  assert.deepEqual((await sync('verwijderd', LID, LID, false, true)).acties, ['ophalen', 'verwijder']);
});

test('lid: een onbereikbaar fotoboek geeft wel een mail', async () => {
  assert.equal((await sync('aanpassen', LID, LID, true)).mails.length, 1);
});
