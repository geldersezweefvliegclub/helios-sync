// Test van de Google accounts per lidtype en de licentie (GOOGLE_LICENTIE), met een nep GoogleAccountService
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { GoogleWorker } from '../src/google/google.worker';
import { heeftGoogleLidtype } from '../src/google/google.lidtypes';

interface Opties { bestaat?: boolean; licentie?: boolean; licentieNa?: number; admin?: boolean; beheert?: boolean; fout?: string; groepen?: string[]; ou?: string }

/** Verwerkt één MQTT event en geeft terug wat er in Google gewijzigd is */
async function sync(lid: Record<string, unknown>, o: Opties = {}) {
  const acties: string[] = [];
  const mails: string[] = [];
  let gevraagd = 0;
  const doe = (naam: string) => async (...args: unknown[]) => { acties.push([naam, ...args.slice(0, 2).filter((a) => typeof a === 'string')].join(' ')); };
  const volledig = { ID: 1, NAAM: 'Jan Jansen', VOORNAAM: 'Jan', ACHTERNAAM: 'Jansen', INLOGNAAM: 'jan', GMAIL: 'jan', VERWIJDERD: false, ...lid };
  const account = { primaryEmail: 'jan@club.nl', name: { givenName: 'Jan', familyName: 'Jansen' }, isAdmin: o.admin ?? false,
    orgUnitPath: o.ou ?? (lid.LIDTYPE_ID === 625 ? '/DDWV' : '/Leden'), externalIds: [{ type: 'organization', value: '1' }] };
  const orgUnits: unknown[] = [];
  const accounts = {
    isGeconfigureerd: () => true,
    emailAdres: (n: string) => `${n}@club.nl`,
    groepAdres: (g: string) => (g.includes('@') ? g : `${g}@club.nl`),
    getGoogleAccount: async () => (o.bestaat === false ? null : account),
    standaardOrgUnit: () => '/',
    maakGoogleAccount: async (g: { orgUnit?: string }) => { acties.push('maak'); orgUnits.push(g.orgUnit); return account; },
    wijzigGoogleAccount: async (_: string, w: { orgUnit?: string }) => { acties.push('wijzig'); orgUnits.push(w.orgUnit); return account; },
    verwijderGoogleAccount: doe('verwijder'),
    getGroepen: async () => o.groepen ?? [],
    voegToeAanGroep: doe('groep+'),
    verwijderUitGroep: doe('groep-'),
    beheertLicenties: () => o.beheert ?? true,
    heeftLicentie: async () => { if (o.fout) throw new Error(o.fout); gevraagd++; return o.licentieNa ? gevraagd > o.licentieNa : o.licentie ?? false; },
    geefLicentie: doe('licentie+'),
    trekLicentieIn: doe('licentie-'),
  };
  const worker = new GoogleWorker(accounts as never, { sendSyncError: async (titel: string) => { mails.push(titel); } } as never, {} as never, {} as never);
  Object.assign(worker, { licentieWachttijd: 0 });
  await worker.onLidGewijzigd({ type: 'aanpassen', resultaat: volledig, voor: volledig } as never);
  return { acties, mails, gevraagd, orgUnits };
}

test('lidtypes met een Google account: leden, donateur, starttoren en DDWV, de rest niet', () => {
  for (const type of [600, 601, 602, 603, 604, 605, 606, 614, 625]) assert.equal(heeftGoogleLidtype(type), true, String(type));
  for (const type of [607, 608, 609, 610, 611, 612, 613, 620, 4144]) assert.equal(heeftGoogleLidtype(type), false, String(type));
});

test('nieuw lid: account, groep leden en licentie', async () => {
  const { acties } = await sync({ LIDTYPE_ID: 602, GOOGLE_LICENTIE: true }, { bestaat: false });
  assert.deepEqual(acties, ['maak', 'groep+ jan leden@club.nl', 'licentie+ jan']);
});

test('nieuwe DDWV vlieger en starttoren: account zonder groep en zonder licentie', async () => {
  assert.deepEqual((await sync({ LIDTYPE_ID: 625, GOOGLE_LICENTIE: false }, { bestaat: false })).acties, ['maak']);
  assert.deepEqual((await sync({ LIDTYPE_ID: 614, GOOGLE_LICENTIE: false }, { bestaat: false })).acties, ['maak']);
});

test('OU: leden en donateurs in /Leden, DDWV vliegers in /DDWV, ook een bestaand account', async () => {
  const ou = async (type: number, o: Opties) => (await sync({ LIDTYPE_ID: type }, o)).orgUnits;

  for (const type of [600, 601, 602, 603, 604, 605, 606]) {
    assert.deepEqual(await ou(type, { bestaat: false }), ['/Leden'], String(type));
    assert.deepEqual(await ou(type, { ou: '/' }), ['/Leden'], String(type));
  }
  assert.deepEqual(await ou(625, { bestaat: false }), ['/DDWV']);
  assert.deepEqual(await ou(625, { ou: '/' }), ['/DDWV']);
  assert.deepEqual(await ou(614, { bestaat: false }), [undefined]);     // starttoren: GOOGLE_ORG_UNIT

  assert.deepEqual(await ou(625, { ou: '/ddwv' }), []);
  assert.deepEqual(await ou(602, { ou: '/leden' }), []);
  assert.deepEqual(await ou(602, { ou: '/Leden/Bestuur' }), []);        // OU onder Leden is ook goed
  assert.deepEqual(await ou(602, { ou: '/LedenOud' }), ['/Leden']);
  assert.deepEqual(await ou(602, { ou: '/Bestuur' }), ['/Leden']);
  assert.deepEqual(await ou(602, { ou: '/DDWV' }), ['/Leden']);         // DDWV vlieger wordt lid
  assert.deepEqual(await ou(625, { ou: '/Leden' }), ['/DDWV']);         // lid wordt DDWV vlieger
  assert.deepEqual(await ou(614, { ou: '/Leden' }), ['/']);             // lid wordt starttoren
  assert.deepEqual(await ou(614, { ou: '/Bestuur' }), []);              // eigen keuze van de beheerder
});

test('donateur: groep donateurs, licentie volgt GOOGLE_LICENTIE', async () => {
  assert.deepEqual((await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: true })).acties, ['groep+ jan donateurs@club.nl', 'licentie+ jan']);
  const groepen = ['donateurs@club.nl'];
  assert.deepEqual((await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: false }, { licentie: true, groepen })).acties, ['licentie- jan']);
  assert.deepEqual((await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: true }, { licentie: true, groepen })).acties, []);
});

test('lid wordt DDWV vlieger: uit de groep leden, licentie weg, account blijft', async () => {
  const { acties } = await sync({ LIDTYPE_ID: 625, GOOGLE_LICENTIE: false }, { licentie: true, groepen: ['leden@club.nl', 'overig@club.nl'] });
  assert.deepEqual(acties, ['groep- jan leden@club.nl', 'licentie- jan']);
});

test('lid wordt cursist: account wordt verwijderd', async () => {
  assert.deepEqual((await sync({ LIDTYPE_ID: 611, GOOGLE_LICENTIE: false })).acties, ['verwijder jan']);
});

test('licentie blijft staan: geen SKU, veld ontbreekt (oude Helios.js) of Workspace beheerder', async () => {
  const groepen = ['leden@club.nl'];
  assert.deepEqual((await sync({ LIDTYPE_ID: 602, GOOGLE_LICENTIE: false }, { licentie: true, beheert: false, groepen })).acties, []);
  assert.deepEqual((await sync({ LIDTYPE_ID: 602 }, { licentie: true, groepen })).acties, []);
  assert.deepEqual((await sync({ LIDTYPE_ID: 602, GOOGLE_LICENTIE: false }, { licentie: true, admin: true, groepen })).acties, []);
});

test('fout bij de licentie: account is wel gemaakt, één mail', async () => {
  const { acties, mails } = await sync({ LIDTYPE_ID: 602, GOOGLE_LICENTIE: true }, { bestaat: false, fout: 'scope ontbreekt' });
  assert.deepEqual(acties, ['maak', 'groep+ jan leden@club.nl']);
  assert.deepEqual(mails, ['Google licentie niet bijgewerkt']);
});

test('nieuwe donateur zonder licentie: wacht op de automatische licentie van Google en trekt die in', async () => {
  const { acties } = await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: false }, { bestaat: false, licentieNa: 2 });
  assert.deepEqual(acties, ['maak', 'groep+ jan donateurs@club.nl', 'licentie- jan']);
});

test('alleen bij een nieuw account zonder licentie wachten, en niet eindeloos', async () => {
  assert.equal((await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: false }, { bestaat: false })).gevraagd, 7);
  assert.equal((await sync({ LIDTYPE_ID: 606, GOOGLE_LICENTIE: false })).gevraagd, 1);
  assert.equal((await sync({ LIDTYPE_ID: 602, GOOGLE_LICENTIE: true }, { bestaat: false })).gevraagd, 1);
});
