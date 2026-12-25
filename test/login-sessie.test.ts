// Test van het ingelogd blijven bij Helios.js tegen een nep Helios.js api:
// inloggen met de sleutel (Login/Systeem), 401 → opnieuw inloggen → opnieuw proberen, en jobs die de sessie hergebruiken
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { ApiService } from '../src/helios/apiservice/api.service';
import { LoginService } from '../src/helios/apiservice/login.service';
import { gezondheidProbleem } from '../src/mqtt/gezondheid';
import { maakTestSleutel } from './nep-sleutel';

Logger.overrideLogger(false);

// toestand van de nep Helios.js api
const nep = {
  logins: 0,
  teller: 0,
  geldigeTokens: new Set<string>(),
  verloopSec: null as number | null,   // gezet: access tokens zijn een JWT met exp = nu + verloopSec
  verzoeken: [] as string[],
};

// JWT-vormig token (alleen de exp claim telt voor de koppeling, de handtekening wordt niet gecontroleerd)
function jwt(id: number, verloopSec: number): string {
  const deel = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${deel({ alg: 'HS256' })}.${deel({ LidID: id, exp: Math.floor(Date.now() / 1000) + verloopSec })}.handtekening`;
}

function nieuweTokens(res: ServerResponse): void {
  nep.teller++;
  const access = nep.verloopSec === null ? `access-${nep.teller}` : jwt(nep.teller, nep.verloopSec);
  nep.geldigeTokens.add(access);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ Authentication: { AccessToken: access, ExpiresInMs: 3600000 } }));
}

async function behandel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pad = new URL(req.url!, 'http://x').pathname;
  nep.verzoeken.push(`${req.method} ${pad}`);
  const auth = req.headers.authorization ?? '';

  if (req.method === 'POST' && pad === '/api/Login/Systeem') {
    let body = '';
    for await (const deel of req) body += deel;
    if (auth || !sleutel.geldig(body)) { res.statusCode = 401; return void res.end(); }
    nep.logins++;
    return nieuweTokens(res);
  }
  // overige endpoints vereisen een geldig bearer token
  const token = auth.startsWith('Bearer ') ? auth.substring(7) : '';
  if (!nep.geldigeTokens.has(token)) { res.statusCode = 401; return void res.end(); }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ dataset: [{ ID: 1 }] }));
}

const sleutel = maakTestSleutel();
let server: Server;
let api: ApiService;
let login: LoginService;

before(async () => {
  server = createServer((req, res) => void behandel(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.HELIOS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  process.env.HELIOS_USERNAME = 'koppeling';
  process.env.HELIOS_SLEUTEL_PATH = sleutel.pad;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  sleutel.opruimen();
});

beforeEach(() => {
  Object.assign(nep, { logins: 0, verloopSec: null, verzoeken: [] });
  nep.geldigeTokens.clear();
  api = new ApiService();
  login = new LoginService(api);
});

const haalLeden = () => api.get<{ dataset: unknown[] }>('Leden/GetObjects', { MAX: '9999' });

test('job met bestaande sessie logt niet opnieuw in', async () => {
  await login.zorgVoorSessie();
  await haalLeden();
  await login.zorgVoorSessie();
  await haalLeden();
  assert.equal(nep.logins, 1);
  assert.equal(login.isIngelogd(), true);
});

test('gelijktijdige jobs delen één login', async () => {
  await Promise.all([login.zorgVoorSessie(), login.zorgVoorSessie(), login.zorgVoorSessie()]);
  assert.equal(nep.logins, 1);
});

test('401 → opnieuw inloggen → request opnieuw versturen', async () => {
  await login.zorgVoorSessie();
  nep.geldigeTokens.clear();   // access token verlopen
  const data = await haalLeden();
  assert.equal(data.dataset.length, 1);
  assert.equal(nep.logins, 2);
  assert.deepEqual(nep.verzoeken.slice(-3), ['GET /api/Leden/GetObjects', 'POST /api/Login/Systeem', 'GET /api/Leden/GetObjects']);
});

test('gelijktijdige 401s delen één login', async () => {
  await login.zorgVoorSessie();
  nep.geldigeTokens.clear();
  await Promise.all([haalLeden(), haalLeden(), haalLeden()]);
  assert.equal(nep.logins, 2);
});

test('vernieuwSessie haalt iedere keer een nieuw access token op', async () => {
  await login.zorgVoorSessie();
  assert.equal(await login.vernieuwSessie(), true);
  assert.equal(await login.vernieuwSessie(), true);
  assert.equal(nep.logins, 3);
  await haalLeden();
});

test('vernieuwSessie zonder sessie logt in', async () => {
  assert.equal(await login.vernieuwSessie(), true);
  assert.equal(nep.logins, 1);
  assert.equal(login.isIngelogd(), true);
});

test('bewaakSessie logt in zonder sessie en doet niets met een sessie', async () => {
  await login.bewaakSessie();
  assert.equal(nep.logins, 1);
  await login.bewaakSessie();
  assert.equal(nep.logins, 1);
});

test('opstarten logt in; zonder sessie is de applicatie niet gezond', async () => {
  login.onApplicationBootstrap();
  try {
    assert.equal(gezondheidProbleem(), 'Geen sessie met Helios');   // inloggen loopt nog
    await login.bewaakSessie();                                        // deelt de lopende login
    assert.equal(nep.logins, 1);
    assert.equal(gezondheidProbleem(), null);
  } finally {
    login.onApplicationShutdown();
  }
  assert.equal(gezondheidProbleem(), null);   // controle na afsluiten verwijderd
});

test('mislukte login gooit een fout, de volgende job probeert opnieuw', async () => {
  process.env.HELIOS_SLEUTEL_PATH = sleutel.anderPad;
  await assert.rejects(login.zorgVoorSessie());
  assert.equal(login.isIngelogd(), false);
  process.env.HELIOS_SLEUTEL_PATH = sleutel.pad;
  await login.zorgVoorSessie();
  assert.equal(nep.logins, 1);
  assert.equal(login.isIngelogd(), true);
});

test('verlopen token: hasBearerToken false, token vergeten', async () => {
  nep.verloopSec = 10;   // binnen de marge van 30 seconden, dus meteen verlopen
  await login.zorgVoorSessie();
  assert.equal(api.hasBearerToken(), false);
  assert.equal(login.isIngelogd(), false);
  assert.equal((api as any).bearerToken, null);
});

test('token met exp ver weg blijft geldig', async () => {
  nep.verloopSec = 3600;
  await login.zorgVoorSessie();
  assert.equal(api.hasBearerToken(), true);
});

test('verlopen token wordt voor het request vernieuwd, zonder 401', async () => {
  nep.verloopSec = 10;
  await login.zorgVoorSessie();
  nep.verloopSec = 3600;   // het vernieuwde token is wel geldig
  await haalLeden();
  assert.equal(nep.logins, 2);
  assert.deepEqual(nep.verzoeken, ['POST /api/Login/Systeem', 'POST /api/Login/Systeem', 'GET /api/Leden/GetObjects']);
});

test('gelijktijdige requests met verlopen token delen één login', async () => {
  nep.verloopSec = 10;
  await login.zorgVoorSessie();
  nep.verloopSec = 3600;
  await Promise.all([haalLeden(), haalLeden(), haalLeden()]);
  assert.equal(nep.verzoeken.filter((v) => v === 'GET /api/Leden/GetObjects').length, 3);
  assert.equal(nep.logins, 2);
});
