// Test van het ingelogd blijven bij Helios.js tegen een nep Helios.js api:
// inloggen → 401 → refresh → opnieuw proberen, refresh geweigerd → opnieuw inloggen, en jobs die de sessie hergebruiken
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { ApiService } from '../src/helios/apiservice/api.service';
import { LoginService } from '../src/helios/apiservice/login.service';

Logger.overrideLogger(false);

// toestand van de nep Helios.js api
const nep = {
  logins: 0,
  refreshes: 0,
  teller: 0,
  geldigeTokens: new Set<string>(),
  geldigeRefresh: new Set<string>(),
  weigerRefresh: false,
  verzoeken: [] as string[],
};

function nieuweTokens(res: ServerResponse): void {
  nep.teller++;
  const access = `access-${nep.teller}`;
  const refresh = `refresh-${nep.teller}`;
  nep.geldigeTokens.add(access);
  nep.geldigeRefresh.add(refresh);
  res.setHeader('Set-Cookie', [`Refresh=${refresh}; Path=/; HttpOnly; SameSite=Strict`]);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ Authentication: { AccessToken: access, ExpiresInMs: 3600000 } }));
}

function behandel(req: IncomingMessage, res: ServerResponse): void {
  const pad = new URL(req.url!, 'http://x').pathname;
  nep.verzoeken.push(`${req.method} ${pad}`);
  const auth = req.headers.authorization ?? '';

  if (req.method === 'GET' && pad === '/api/Login/Login') {
    const verwacht = `Basic ${Buffer.from('koppeling:geheim').toString('base64')}`;
    if (auth !== verwacht) { res.statusCode = 401; return void res.end(); }
    nep.logins++;
    return nieuweTokens(res);
  }
  if (req.method === 'POST' && pad === '/api/Login/refresh') {
    nep.refreshes++;
    const cookie = /(?:^|;\s*)Refresh=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (nep.weigerRefresh || !cookie || !nep.geldigeRefresh.has(cookie)) { res.statusCode = 401; return void res.end(); }
    nep.geldigeRefresh.delete(cookie);
    return nieuweTokens(res);
  }
  // overige endpoints vereisen een geldig bearer token
  const token = auth.startsWith('Bearer ') ? auth.substring(7) : '';
  if (!nep.geldigeTokens.has(token)) { res.statusCode = 401; return void res.end(); }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ dataset: [{ ID: 1 }] }));
}

let server: Server;
let api: ApiService;
let login: LoginService;

before(async () => {
  server = createServer(behandel);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.HELIOS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  process.env.HELIOS_USERNAME = 'koppeling';
  process.env.HELIOS_PASSWORD = 'geheim';
});

after(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  Object.assign(nep, { logins: 0, refreshes: 0, weigerRefresh: false, verzoeken: [] });
  nep.geldigeTokens.clear();
  nep.geldigeRefresh.clear();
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

test('401 → refresh → request opnieuw versturen', async () => {
  await login.zorgVoorSessie();
  nep.geldigeTokens.clear();   // access token verlopen
  const data = await haalLeden();
  assert.equal(data.dataset.length, 1);
  assert.equal(nep.refreshes, 1);
  assert.equal(nep.logins, 1);
  assert.deepEqual(nep.verzoeken.slice(-3), ['GET /api/Leden/GetObjects', 'POST /api/Login/refresh', 'GET /api/Leden/GetObjects']);
});

test('gelijktijdige 401s delen één refresh', async () => {
  await login.zorgVoorSessie();
  nep.geldigeTokens.clear();
  await Promise.all([haalLeden(), haalLeden(), haalLeden()]);
  assert.equal(nep.refreshes, 1);
  assert.equal(nep.logins, 1);
});

test('refresh geweigerd → opnieuw inloggen → request opnieuw versturen', async () => {
  await login.zorgVoorSessie();
  nep.geldigeTokens.clear();
  nep.weigerRefresh = true;
  const data = await haalLeden();
  assert.equal(data.dataset.length, 1);
  assert.equal(nep.refreshes, 1);
  assert.equal(nep.logins, 2);
});

test('vernieuwSessie vernieuwt met het refresh token, het nieuwe refresh token wordt bewaard', async () => {
  await login.zorgVoorSessie();
  assert.equal(await login.vernieuwSessie(), true);
  assert.equal(await login.vernieuwSessie(), true);   // het eerste refresh token is nu ongeldig
  assert.equal(nep.refreshes, 2);
  assert.equal(nep.logins, 1);
  await haalLeden();
});

test('vernieuwSessie logt opnieuw in als vernieuwen geweigerd wordt', async () => {
  await login.zorgVoorSessie();
  nep.weigerRefresh = true;
  assert.equal(await login.vernieuwSessie(), true);
  assert.equal(nep.logins, 2);
});

test('vernieuwSessie doet niets als er niet ingelogd is', async () => {
  assert.equal(await login.vernieuwSessie(), false);
  assert.equal(nep.verzoeken.length, 0);
});

test('mislukte login gooit een fout, de volgende job probeert opnieuw', async () => {
  process.env.HELIOS_PASSWORD = 'fout';
  await assert.rejects(login.zorgVoorSessie());
  assert.equal(login.isIngelogd(), false);
  process.env.HELIOS_PASSWORD = 'geheim';
  await login.zorgVoorSessie();
  assert.equal(nep.logins, 1);
  assert.equal(login.isIngelogd(), true);
});
