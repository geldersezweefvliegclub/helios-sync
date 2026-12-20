// Test van de regels voor de gedeelde albums van het fotoboek: FOTOBOEK_ALBUMS splitsen, de rol per album en
// wat er per album moet veranderen
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { AlbumLid, bepaalAlbumWijzigingen, jaarVanAlbum, parseAlbumNamen, rolVoorAlbum } from '../src/fotoboek/fotoboek.albums';

test('parseAlbumNamen: komma gescheiden, quotes, spaties en lege waarden', () => {
  assert.deepEqual(parseAlbumNamen(undefined), []);
  assert.deepEqual(parseAlbumNamen(''), []);
  assert.deepEqual(parseAlbumNamen('Zomerkamp'), ['Zomerkamp']);
  assert.deepEqual(parseAlbumNamen(' Zomerkamp , Werkweek ,, '), ['Zomerkamp', 'Werkweek']);
  assert.deepEqual(parseAlbumNamen('Zomerkamp,"Lieren, starten en landen", Werkweek'), ['Zomerkamp', 'Lieren, starten en landen', 'Werkweek']);
  assert.deepEqual(parseAlbumNamen('"De ""Ka-8"" vliegt",Werkweek'), ['De "Ka-8" vliegt', 'Werkweek']);
});

test('jaarVanAlbum: alleen een jaartal vanaf 2000', () => {
  assert.equal(jaarVanAlbum('2025'), 2025);
  assert.equal(jaarVanAlbum(' 2000 '), 2000);
  assert.equal(jaarVanAlbum('1999'), null);
  assert.equal(jaarVanAlbum('Fotoboek 2025'), null);
  assert.equal(jaarVanAlbum('20251'), null);
});

test('rolVoorAlbum: alle jaren editor zolang FOTOBOEK_EDITOR_JAREN leeg of 0 is', () => {
  assert.equal(rolVoorAlbum('2026', 2026, 0), 'editor');
  assert.equal(rolVoorAlbum('2003', 2026, 0), 'editor');
  assert.equal(rolVoorAlbum('2003', 2026, NaN), 'editor');
});

test('rolVoorAlbum: laatste twee jaar editor, daarvoor viewer, ook na de jaarwisseling', () => {
  assert.equal(rolVoorAlbum('2026', 2026, 2), 'editor');
  assert.equal(rolVoorAlbum('2025', 2026, 2), 'editor');
  assert.equal(rolVoorAlbum('2024', 2026, 2), 'viewer');
  assert.equal(rolVoorAlbum('2027', 2026, 2), 'editor');   // album van volgend jaar al aangemaakt
  assert.equal(rolVoorAlbum('2025', 2027, 2), 'viewer');   // na de jaarwisseling
});

test('rolVoorAlbum: andere albums viewer', () => {
  assert.equal(rolVoorAlbum('Zomerkamp', 2026, 0), 'viewer');
  assert.equal(rolVoorAlbum('Zomerkamp', 2026, 2), 'viewer');
});

const beheerd = (id: string): boolean => id !== 'admin' && id !== 'extern';

test('bepaalAlbumWijzigingen: ontbrekende leden toevoegen, leden zonder recht verwijderen', () => {
  const huidig: AlbumLid[] = [{ userId: 'a', rol: 'editor' }, { userId: 'weg', rol: 'editor' }];
  const w = bepaalAlbumWijzigingen(huidig, new Set(['a', 'b']), 'editor', true, beheerd);
  assert.deepEqual(w.toevoegen, [{ userId: 'b', rol: 'editor' }]);
  assert.deepEqual(w.rolWijzigen, []);
  assert.deepEqual(w.verwijderen, ['weg']);
});

test('bepaalAlbumWijzigingen: jaaralbum dwingt de rol af', () => {
  const huidig: AlbumLid[] = [{ userId: 'a', rol: 'editor' }, { userId: 'b', rol: 'viewer' }];
  const w = bepaalAlbumWijzigingen(huidig, new Set(['a', 'b']), 'viewer', true, beheerd);
  assert.deepEqual(w.rolWijzigen, [{ userId: 'a', rol: 'viewer' }]);
});

test('bepaalAlbumWijzigingen: ander album laat een handmatig aangepaste rol staan', () => {
  const huidig: AlbumLid[] = [{ userId: 'a', rol: 'editor' }];
  const w = bepaalAlbumWijzigingen(huidig, new Set(['a', 'b']), 'viewer', false, beheerd);
  assert.deepEqual(w.toevoegen, [{ userId: 'b', rol: 'viewer' }]);
  assert.deepEqual(w.rolWijzigen, []);
});

test('bepaalAlbumWijzigingen: niet-beheerde gebruikers blijven altijd staan', () => {
  const huidig: AlbumLid[] = [{ userId: 'admin', rol: 'editor' }, { userId: 'extern', rol: 'viewer' }];
  const w = bepaalAlbumWijzigingen(huidig, new Set(['a']), 'editor', true, beheerd);
  assert.deepEqual(w.verwijderen, []);
  assert.deepEqual(w.rolWijzigen, []);
});

import { avatarTijd } from '../src/helios/helios.avatar';

test('avatarTijd: tijdstempel uit de bestandsnaam van de avatar', () => {
  assert.deepEqual(avatarTijd('https://x/helios/avatars/RichardJ-20261212164259.png'), new Date(2026, 11, 12, 16, 42, 59));
  assert.deepEqual(avatarTijd('https://x/avatars/de-vries-20250101000000.JPG'), new Date(2025, 0, 1, 0, 0, 0));
  assert.equal(avatarTijd('https://x/avatars/RichardJ.png'), null);
});
