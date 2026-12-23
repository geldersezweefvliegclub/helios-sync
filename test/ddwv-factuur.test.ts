// DDWV facturen: e-Boekhouden mailt ze direct naar het lid en verwerkt ze in de boekhouding. Contributiefacturen niet
import { test, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { EboekhoudenApiService } from '../src/e-boekhouden/eboekhouden-api.service';
import { EboekhoudenWorker } from '../src/e-boekhouden/eboekhouden.worker';
import { FacturenService } from '../src/helios/apiservice/facturen.service';
import { ContributieFactuurEvent, DdwvFactuurEvent } from '../src/mqtt/mqtt.events';

Logger.overrideLogger(false);

let aangemaakt: any[] = [];         // body van iedere POST /v1/invoice
let bestaand: any[] = [];
let weiger: string | null = null;   // foutmelding van e-Boekhouden bij het aanmaken
let extRefs: [string, string][] = [];
let opgeslagen: any[] = [];         // body van iedere PUT naar Helios.js
let pdfUrl: string | undefined;
let foutmails: string[] = [];

// nep e-Boekhouden
const server = createServer(async (req, res) => {
  let tekst = '';
  for await (const deel of req) tekst += deel;
  const json = (data: unknown, status = 200) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
  const pad = new URL(req.url!, 'http://x').pathname;
  if (pad === '/v1/session') return json({ token: 't', expiresIn: 3600 });
  if (pad === '/v1/member') return json({ items: [{ id: 7, memberNumber: '123', name: 'Jan' }], count: 1 });
  if (pad === '/v1/invoicetemplate') return json({ items: [{ id: 3, name: 'x', active: true }], count: 1 });
  if (pad === '/v1/ledger') return json({ items: [{ id: 5, code: '8000', description: 'DDWV' }], count: 1 });
  if (pad === '/v1/invoice' && req.method === 'GET') return json({ items: bestaand, count: bestaand.length });
  if (pad === '/v1/invoice') {
    if (weiger) return json({ code: weiger }, 400);
    aangemaakt.push(JSON.parse(tekst));
    return json({ id: 1, invoiceNumber: 'F1', inExVat: 'EX' }, 201);
  }
  return json({ id: 1, invoiceNumber: 'F1', totalAmount: 21, urlPdfFile: pdfUrl });   // GET /v1/invoice/{id}
});

let worker: EboekhoudenWorker;
beforeEach(async () => {
  if (!server.listening) { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); server.unref(); }
  aangemaakt = []; bestaand = []; weiger = null; extRefs = []; foutmails = []; opgeslagen = []; pdfUrl = 'https://e-boekhouden.example/f/1';
  const env: Record<string, string> = { EB_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, EB_ACCESS_TOKEN: 'x' };
  const config = { get: (k: string, d?: string) => env[k] ?? d, getOrThrow: (k: string) => env[k] } as any;
  const facturen = new FacturenService({ put: async (_pad: string, body: any) => {
    opgeslagen.push(body);
    if (body.EXT_REF) extRefs.push([body.GUID, body.EXT_REF]);
  } } as any);
  worker = new EboekhoudenWorker(new EboekhoudenApiService(config), config,
    { sendSyncError: async (onderwerp: string) => { foutmails.push(onderwerp); } } as any,
    { zorgVoorSessie: async () => undefined } as any, {} as any, facturen);
});

const ddwv = () => new DdwvFactuurEvent({
  LID_ID: 1, LIDNR: '123', NAAM: 'Jan <b>', DATUM: '2027-06-14', OMSCHRIJVING: 'DDWV 2027-06-14',
  REGELS: [
    { TRANSACTIE_ID: 11, TRANSACTIE_GUID: 'g11', CODE: '8000', OMSCHRIJVING: 'Basistarief', AANTAL: 1, BEDRAG_PER_EENHEID: 20 },
    { TRANSACTIE_ID: 12, TRANSACTIE_GUID: 'g12', CODE: '8000', OMSCHRIJVING: 'Administratiekosten', AANTAL: 1, BEDRAG_PER_EENHEID: 1 },
  ],
} as any);

test('DDWV factuur: gemaild naar het lid, verwerkt in de boekhouding, factuurdatum vandaag', async () => {
  await worker.onDdwvFactuur(ddwv());
  assert.equal(aangemaakt.length, 1);
  const [f] = aangemaakt;
  assert.equal(f.email.fromEmail, 'ddwv@gezc.org');
  assert.equal(f.email.subject, 'Factuur DDWV vliegdag 14-06-2027');
  assert.match(f.email.body, /Beste Jan &lt;b&gt;,/);
  assert.deepEqual(f.mutation, { description: 'DDWV 2027-06-14' });
  assert.equal(f.date, new Intl.DateTimeFormat('sv-SE', { timeZone: process.env.TZ || 'Europe/Amsterdam' }).format(new Date()));
  assert.equal(f.reference, 'Helios transactie 11');
  assert.equal(f.items.length, 2);
  assert.deepEqual(extRefs, [['g11', 'F1'], ['g12', 'F1']]);
  assert.deepEqual(foutmails, []);
});

test('de link naar de factuur gaat naar BETAAL_URL; ontbreekt hij of is hij te lang, dan alleen het factuurnummer', async () => {
  await worker.onDdwvFactuur(ddwv());
  assert.deepEqual(opgeslagen[0], { GUID: 'g11', EXT_REF: 'F1', BETAAL_URL: 'https://e-boekhouden.example/f/1' });
  for (const url of [undefined, `https://x.example/${'a'.repeat(500)}`]) {
    opgeslagen = [];
    pdfUrl = url;
    await worker.onDdwvFactuur(ddwv());
    assert.deepEqual(opgeslagen, [{ GUID: 'g11', EXT_REF: 'F1' }, { GUID: 'g12', EXT_REF: 'F1' }]);
  }
});

test('bestaat de factuur al: niet nog eens aangemaakt, gemaild of verwerkt', async () => {
  bestaand = [{ id: 1, invoiceNumber: 'F1', reference: 'Helios transactie 11' }];
  await worker.onDdwvFactuur(ddwv());
  assert.equal(aangemaakt.length, 0);
  assert.equal(extRefs.length, 2);
});

test('e-Boekhouden weigert (bv. relatie zonder e-mailadres): foutmail, geen factuurnummer in Helios', async () => {
  weiger = 'FACT_EMAIL_001';
  await worker.onDdwvFactuur(ddwv());
  assert.equal(foutmails.length, 1);
  assert.deepEqual(extRefs, []);
});

test('contributiefactuur blijft ongewijzigd: niet gemaild, niet verwerkt, eigen datum', async () => {
  await worker.onContributieFactuur(new ContributieFactuurEvent({
    FACTUUR_ID: 1, FACTUUR_GUID: 'g', LIDNR: '123', NAAM: 'Jan', DATUM: '2027-01-01', OMSCHRIJVING: 'Contributie',
    REGELS: [{ CODE: '602', OMSCHRIJVING: 'Lid', AANTAL: 1, BEDRAG_PER_EENHEID: 100 }],
  } as any));
  assert.equal(aangemaakt.length, 1);
  assert.equal(aangemaakt[0].email, undefined);
  assert.equal(aangemaakt[0].mutation, undefined);
  assert.equal(aangemaakt[0].date, '2027-01-01');
});
