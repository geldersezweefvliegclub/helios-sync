import { HeliosLidTypes, Rol } from '../helios/helios.types';

/**
 * Google groepen per lidtype (deel vóór de @, domein = GOOGLE_DOMAIN). Een account in een van deze groepen dat bij geen
 * enkel lid hoort, wordt door de bulk sync VERWIJDERD. Zet hier dus geen groepen voor rollen bij, zie GOOGLE_ROL_GROEPEN.
 */
export const GOOGLE_GROEP_LID      = 'leden';

export const GOOGLE_GROEP_DONATEUR = 'donateurs';
export const GOOGLE_BEHEERDE_GROEPEN = [GOOGLE_GROEP_LID, GOOGLE_GROEP_DONATEUR];

/**
 * LidTypes die een Google account krijgen, met de groep waar ze lid van worden (null = geen groep). Met dat account
 * loggen ze in op Helios.js; of het ook een Workspace licentie krijgt, staat per lid in GOOGLE_LICENTIE.
 * LidTypes die hier niet in staan (cursist, rittenkaarthouder, zusterclub, systeem account, ...) krijgen geen account;
 * een bestaand account van zo'n lid wordt verwijderd.
 * Gelijk houden met GOOGLE_LIDTYPES in Helios.js (src/core/enums/LidType.ts).
 */
export const GOOGLE_LIDTYPE_GROEP: Partial<Record<HeliosLidTypes, string | null>> = {
  [HeliosLidTypes.STUDENTENLID]:  GOOGLE_GROEP_LID,
  [HeliosLidTypes.ERELID]:        GOOGLE_GROEP_LID,
  [HeliosLidTypes.LID]:           GOOGLE_GROEP_LID,
  [HeliosLidTypes.JEUGDLID]:      GOOGLE_GROEP_LID,
  [HeliosLidTypes.PRIVATE_OWNER]: GOOGLE_GROEP_LID,
  [HeliosLidTypes.VETERAAN]:      GOOGLE_GROEP_LID,
  [HeliosLidTypes.DONATEUR]:      GOOGLE_GROEP_DONATEUR,
  [HeliosLidTypes.STARTTOREN]:    null,
  [HeliosLidTypes.DDWV_VLIEGER]:  null,
};

/**
 * De organisatie-eenheid (OU) in Google Workspace per lidtype: leden en donateurs in /Leden, DDWV vliegers in /DDWV.
 * Andere accounts (starttoren) komen in GOOGLE_ORG_UNIT. Een OU daaronder, bv. /Leden/Bestuur, is ook goed.
 * De OU moet al bestaan, helios-sync maakt hem niet aan. Het e-mailadres verandert er niet door.
 */
export const GOOGLE_LIDTYPE_ORG_UNIT: Partial<Record<HeliosLidTypes, string>> = {
  [HeliosLidTypes.STUDENTENLID]:  '/Leden',
  [HeliosLidTypes.ERELID]:        '/Leden',
  [HeliosLidTypes.LID]:           '/Leden',
  [HeliosLidTypes.JEUGDLID]:      '/Leden',
  [HeliosLidTypes.PRIVATE_OWNER]: '/Leden',
  [HeliosLidTypes.VETERAAN]:      '/Leden',
  [HeliosLidTypes.DONATEUR]:      '/Leden',
  [HeliosLidTypes.DDWV_VLIEGER]:  '/DDWV',
};

/**
 * Google groepen per rol (ROLLEN_ID): een lid met de rol komt in de groep, zonder de rol gaat het eruit.
 * Dit is de naam van de groep in Google Workspace, niet het e-mailadres. De groep moet al bestaan.
 */
export const GOOGLE_ROL_GROEPEN: { rol: Rol; groep: string }[] = [
  { rol: Rol.Instructeur, groep: 'Instructeurs' },
  { rol: Rol.Lierist,     groep: 'Lieristen' },
  { rol: Rol.LIO,         groep: 'Lieristen in opleiding' },
  { rol: Rol.Startleider, groep: 'Startleiders' },
];

/** Krijgt een lid met dit lidtype een Google account? */
export function heeftGoogleLidtype(lidtypeId: number): boolean {
  return GOOGLE_LIDTYPE_GROEP[lidtypeId as HeliosLidTypes] !== undefined;
}
