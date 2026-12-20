// Ophalen van de avatar van een lid (AVATAR in Helios), voor de profielfoto in Google en het fotoboek.

// Grotere avatars worden niet doorgestuurd (Pegasus verkleint foto's al bij het uploaden)
const MAX_FOTO_BYTES = 5 * 1024 * 1024;

// extensie → mime type van de afbeeldingen die we doorsturen (Google accepteert JPEG, PNG, GIF en BMP)
export const FOTO_MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jpe': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp',
};

export interface Avatar {
  data: Buffer;
  mimeType: string;
  extensie: string;   // bij het mime type, bv. .png
}

/**
 * Haalt de avatar op. Gooit een fout als dat niet lukt of als het geen bruikbare afbeelding is
 * (geen JPEG, PNG, GIF of BMP, leeg of groter dan MAX_FOTO_BYTES).
 */
export async function downloadAvatar(url: string): Promise<Avatar> {
  // fetch geeft bij een verbindingsfout alleen 'fetch failed', de echte reden (bv. verlopen certificaat) zit in cause
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) }).catch((err) => {
    throw new Error(`avatar ${url} niet op te halen: ${(err as { cause?: unknown }).cause ?? err}`);
  });
  if (!response.ok) throw new Error(`avatar ${url} niet op te halen: HTTP ${response.status}`);

  const extensie = (url.match(/\.[a-z]+$/i)?.[0] ?? '').toLowerCase();
  const header = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const mimeType = Object.values(FOTO_MIME_TYPES).includes(header ?? '') ? header! : FOTO_MIME_TYPES[extensie];
  if (!mimeType) throw new Error(`avatar ${url} is geen JPEG, PNG, GIF of BMP (${header})`);

  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0 || data.length > MAX_FOTO_BYTES) {
    throw new Error(`avatar ${url} heeft een onbruikbare grootte (${data.length} bytes)`);
  }

  const bijMime = Object.keys(FOTO_MIME_TYPES).find((e) => FOTO_MIME_TYPES[e] === mimeType)!;
  return { data, mimeType, extensie: FOTO_MIME_TYPES[extensie] === mimeType ? extensie : bijMime };
}

/**
 * Het moment waarop de avatar in Helios gezet is, uit de tijdstempel in de bestandsnaam
 * (…/avatars/RichardJ-20261212164259.png → 12-12-2026 16:42:59, lokale tijd). Null als er geen tijdstempel in staat.
 */
export function avatarTijd(url: string): Date | null {
  const m = url.match(/-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.[a-z]+$/i);
  if (!m) return null;
  const [jaar, maand, dag, uur, minuut, seconde] = m.slice(1).map(Number);
  const tijd = new Date(jaar, maand - 1, dag, uur, minuut, seconde);
  return isNaN(tijd.getTime()) ? null : tijd;
}
