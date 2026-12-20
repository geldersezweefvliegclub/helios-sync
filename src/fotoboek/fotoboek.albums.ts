// Regels voor de gedeelde albums van het fotoboek, zonder API calls zodat ze los te testen zijn.

export type AlbumRol = 'editor' | 'viewer';

// jaaralbums worden automatisch gedeeld vanaf dit jaar
export const EERSTE_JAAR = 2000;

/**
 * Splitst FOTOBOEK_ALBUMS in albumnamen: komma gescheiden, een naam met een komma tussen dubbele quotes,
 * "" binnen quotes is een quote in de naam. Spaties rond een naam en lege namen vallen weg.
 *
 *    Zomerkamp,"Lieren, starten en landen", Werkweek  →  [Zomerkamp, Lieren, starten en landen, Werkweek]
 */
export function parseAlbumNamen(waarde: string | undefined): string[] {
  const namen: string[] = [];
  if (!waarde) return namen;

  let naam = '';
  let inQuotes = false;
  for (let i = 0; i < waarde.length; i++) {
    const teken = waarde[i];
    if (inQuotes) {
      if (teken === '"' && waarde[i + 1] === '"') {
        naam += '"';
        i++;
      } else if (teken === '"') {
        inQuotes = false;
      } else {
        naam += teken;
      }
    } else if (teken === '"') {
      inQuotes = true;
    } else if (teken === ',') {
      namen.push(naam);
      naam = '';
    } else {
      naam += teken;
    }
  }
  namen.push(naam);

  return namen.map((n) => n.trim()).filter((n) => n.length > 0);
}

/** Het jaar van een jaaralbum (naam is alleen een jaartal vanaf EERSTE_JAAR), anders null */
export function jaarVanAlbum(albumNaam: string): number | null {
  const naam = albumNaam.trim();
  if (!/^\d{4}$/.test(naam)) return null;
  const jaar = Number(naam);
  return jaar >= EERSTE_JAAR ? jaar : null;
}

/**
 * De rol van leden in een gedeeld album.
 *  - jaaralbum: editor in de laatste editorJaren jaren (huidig jaar meegeteld), daarvoor viewer.
 *    editorJaren 0 (of leeg) = alle jaren editor. Een album van een toekomstig jaar is altijd editor.
 *  - ander album: viewer
 */
export function rolVoorAlbum(albumNaam: string, huidigJaar: number, editorJaren: number): AlbumRol {
  const jaar = jaarVanAlbum(albumNaam);
  if (jaar === null) return 'viewer';
  if (!editorJaren || editorJaren <= 0) return 'editor';
  return jaar > huidigJaar - editorJaren ? 'editor' : 'viewer';
}

export interface AlbumLid {
  userId: string;
  rol: AlbumRol;
}

export interface AlbumWijzigingen {
  toevoegen: AlbumLid[];
  rolWijzigen: AlbumLid[];   // met de nieuwe rol
  verwijderen: string[];     // userIds
}

/**
 * Bepaalt wat er in een album moet veranderen.
 *
 * @param huidig      leden die nu in het album staan
 * @param gewenst     userIds van de gebruikers van leden met recht
 * @param rol         rol van de leden in dit album
 * @param afdwingen   true (jaaralbum): een afwijkende rol wordt gecorrigeerd. false (ander album): een rol die
 *                    de beheerder handmatig heeft aangepast blijft staan
 * @param isBeheerd   alleen beheerde gebruikers worden verwijderd; andere gebruikers blijven altijd staan
 */
export function bepaalAlbumWijzigingen(
  huidig: AlbumLid[],
  gewenst: ReadonlySet<string>,
  rol: AlbumRol,
  afdwingen: boolean,
  isBeheerd: (userId: string) => boolean,
): AlbumWijzigingen {
  const huidigPerId = new Map(huidig.map((l) => [l.userId, l]));
  const wijzigingen: AlbumWijzigingen = { toevoegen: [], rolWijzigen: [], verwijderen: [] };

  for (const userId of gewenst) {
    const lid = huidigPerId.get(userId);
    if (!lid) {
      wijzigingen.toevoegen.push({ userId, rol });
    } else if (afdwingen && lid.rol !== rol) {
      wijzigingen.rolWijzigen.push({ userId, rol });
    }
  }

  for (const lid of huidig) {
    if (!gewenst.has(lid.userId) && isBeheerd(lid.userId)) {
      wijzigingen.verwijderen.push(lid.userId);
    }
  }

  return wijzigingen;
}
