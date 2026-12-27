import { HeliosLidTypes } from '../helios/helios.types';

/** Google groepen die door helios-sync beheerd worden (deel vóór de @, domein = GOOGLE_DOMAIN) */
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
 * LidTypes met een eigen organisatie-eenheid (OU) in Google Workspace. Alle andere accounts komen in GOOGLE_ORG_UNIT.
 * De OU moet al bestaan, helios-sync maakt hem niet aan. Het e-mailadres verandert er niet door.
 */
export const GOOGLE_LIDTYPE_ORG_UNIT: Partial<Record<HeliosLidTypes, string>> = {
  [HeliosLidTypes.DDWV_VLIEGER]: '/DDWV',
};

/** Krijgt een lid met dit lidtype een Google account? */
export function heeftGoogleLidtype(lidtypeId: number): boolean {
  return GOOGLE_LIDTYPE_GROEP[lidtypeId as HeliosLidTypes] !== undefined;
}
