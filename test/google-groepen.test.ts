// Test van het opzoeken van een Google groep op naam, met een nep Directory API
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { GoogleAccountService } from '../src/google/google.account.service';

function maakService(paginas: { name: string; email: string }[][]) {
  const service = new GoogleAccountService({ get: () => 'club.nl', getOrThrow: () => 'club.nl' } as never);
  const aanroepen: { domain?: string; pageToken?: string }[] = [];
  const list = async (p: { domain?: string; pageToken?: string }) => {
    aanroepen.push(p);
    const nr = Number(p.pageToken ?? 0);
    return { data: { groups: paginas[nr], nextPageToken: nr + 1 < paginas.length ? String(nr + 1) : undefined } };
  };
  Object.assign(service, { directory: { groups: { list } } });
  return { service, aanroepen };
}

test('groep op naam: alle pagina\'s, hoofdletters maken niet uit, daarna uit de cache', async () => {
  const { service, aanroepen } = maakService([
    [{ name: 'Lieristen', email: 'Lieristen@club.nl' }],
    [{ name: 'Lieristen in Opleiding', email: 'lio@club.nl' }],
  ]);
  assert.equal(await service.zoekGroepAdres('Lieristen in opleiding'), 'lio@club.nl');
  assert.equal(await service.zoekGroepAdres('Lieristen'), 'lieristen@club.nl');
  assert.deepEqual(aanroepen.map((a) => a.domain), ['club.nl', 'club.nl']);
});

test('groep op naam: onbekend is null en wordt opnieuw opgezocht, dubbele naam is een fout', async () => {
  const groepen = [{ name: 'Dubbel', email: 'a@club.nl' }, { name: 'Dubbel', email: 'b@club.nl' }];
  const { service } = maakService([groepen]);
  assert.equal(await service.zoekGroepAdres('Instructeurs'), null);
  groepen.push({ name: 'Instructeurs', email: 'instructeurs@club.nl' });
  assert.equal(await service.zoekGroepAdres('Instructeurs'), 'instructeurs@club.nl');
  await assert.rejects(service.zoekGroepAdres('Dubbel'), /Meerdere Google groepen/);
});
