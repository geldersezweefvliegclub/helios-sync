export interface LidRecord {
  ID: number;
  GUID: string;     // Helios.js wijst een record aan met de GUID, niet met het ID
  NAAM: string;
  VOORNAAM?: string;
  TUSSENVOEGSEL?: string;
  ACHTERNAAM?: string;
  INLOGNAAM: string;
  EMAIL?: string;
  GMAIL?: string;       // gebruikersnaam van het Google Workspace account (deel vóór de @)
  GOOGLE_LICENTIE?: boolean;   // krijgt het Google account een Workspace licentie; ontbreekt bij een oude Helios.js
  LIDTYPE_ID: number;
  STATUSTYPE_ID?: number;
  VERWIJDERD: boolean;
  LIDNR?: string;
  MEDICAL?: string;
  MOBIEL?: string;
  NOODNUMMER?: string;
  AVATAR?: string;

  ROLLEN_ID?: string | null;   // rollen van het lid, comma-separated Rol; ontbreekt bij een oude Helios

  // Welke rol heeft het lid?
  BEHEERDER: boolean;
  LIERIST: boolean;
  LIERIST_IO: boolean;
  STARTLEIDER: boolean;
  INSTRUCTEUR: boolean;
  CIMT: boolean;
  DDWV_CREW: boolean;
  DDWV_BEHEERDER: boolean;
  STARTTOREN: boolean;
  ROOSTER: boolean;
  SLEEPVLIEGER: boolean;
  RAPPORTEUR: boolean;
  GASTENVLIEGER: boolean;
  TECHNICUS: boolean;
}
