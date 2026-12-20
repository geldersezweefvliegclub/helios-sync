import { HeliosLidTypes } from '../helios/helios.types';

/**
 * LidTypes van vliegende leden die een gebruiker in het fotoboek krijgen. Het lid logt in het fotoboek in met
 * zijn Google Workspace account, dus alleen lidtypes die ook een Google account krijgen (GOOGLE_LIDTYPE_GROEP)
 * hebben hier zin. Een bestaande gebruiker van een lid met een ander lidtype wordt verwijderd.
 */
export const FOTOBOEK_LIDTYPES: ReadonlySet<number> = new Set<number>([
  HeliosLidTypes.STUDENTENLID,
  HeliosLidTypes.ERELID,
  HeliosLidTypes.LID,
  HeliosLidTypes.JEUGDLID,
  HeliosLidTypes.PRIVATE_OWNER,
  HeliosLidTypes.VETERAAN,
]);
