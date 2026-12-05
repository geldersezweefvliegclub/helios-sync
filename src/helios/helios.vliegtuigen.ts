export interface VliegtuigRecord {
  ID: number;
  GUID: string;     // Helios.js wijst een record aan met de GUID, niet met het ID
  NAAM?: string;
  REGISTRATIE?: string;
  FLARMCODE?: string;
}
