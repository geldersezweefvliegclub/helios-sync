import { HeliosLidTypes } from '../helios/helios.types';

/** Google groepen die door helios-sync beheerd worden (deel vóór de @, domein = GOOGLE_DOMAIN) */
export const GOOGLE_GROEP_LID      = 'leden';

/**
 * Donateurs krijgen geen Google account meer (sinds 2026-11-30). De groep blijft beheerd, zodat
 * de opruimronde accounts die er nog in staan als weesaccount verwijdert.
 */
export const GOOGLE_GROEP_DONATEUR = 'donateurs';
export const GOOGLE_BEHEERDE_GROEPEN = [GOOGLE_GROEP_LID, GOOGLE_GROEP_DONATEUR];

/**
 * LidTypes die een Google Workspace account krijgen, met de groep waar ze lid van worden.
 * LidTypes die hier niet in staan (donateur, DDWV, systeem accounts, zusterclub, ...) krijgen geen
 * account; een bestaand account van zo'n lid wordt verwijderd.
 * Deze leden moeten in Helios.js met Google inloggen: gelijk houden met GOOGLE_LIDTYPES in
 * Helios.js src/modules/login/login.service.ts.
 */
export const GOOGLE_LIDTYPE_GROEP: Partial<Record<HeliosLidTypes, string>> = {
  [HeliosLidTypes.STUDENTENLID]:  GOOGLE_GROEP_LID,
  [HeliosLidTypes.ERELID]:        GOOGLE_GROEP_LID,
  [HeliosLidTypes.LID]:           GOOGLE_GROEP_LID,
  [HeliosLidTypes.JEUGDLID]:      GOOGLE_GROEP_LID,
  [HeliosLidTypes.PRIVATE_OWNER]: GOOGLE_GROEP_LID,
  [HeliosLidTypes.VETERAAN]:      GOOGLE_GROEP_LID,
};
