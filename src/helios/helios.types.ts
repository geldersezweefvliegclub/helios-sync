export enum HeliosLidTypes {
   STUDENTENLID = 600,
   ERELID = 601,
   LID = 602,
   JEUGDLID = 603,
   PRIVATE_OWNER = 604,
   VETERAAN = 605,
   DONATEUR = 606,
   ZUSTERCLUB = 607,
   RITTENKAARTHOUDER = 608,
   NIEUW_LID = 609,
   OPROTKABEL = 610,
   CURSIST = 611,
   PENNINGMEESTER = 612,
   SYSTEEM_ACCOUNT = 613,
   STARTTOREN = 614,
   WACHTLIJST = 620,
   DDWV_VLIEGER = 625,
   SVS_SLEEPVLIEGER = 4144,
}

/** Rollen van een lid (ROLLEN_ID). Gelijk houden met Rol in Helios.js (src/core/enums/Rol.ts). */
export enum Rol {
  Beheerder = 2700,
  CIMT = 2701,
  Instructeur = 2702,
  Rapporteur = 2703,
  Lierist = 2704,
  LIO = 2705,
  DDWVCrew = 2706,
  DDWVBeheerder = 2707,
  Startleider = 2708,
  Technicus = 2709,
  Rooster = 2710,
  Starttoren = 2711,
  Sleepvlieger = 2712,
  Gastenvlieger = 2713,
  Iedereen = 2750,       // impliciete rol, staat nooit in ROLLEN_ID
}
