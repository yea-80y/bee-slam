/**
 * bee's /bytes answers everything as application/octet-stream: it keeps no type. A browser shows a
 * picture anyway, but the readers that make a link's card (Facebook, WhatsApp and others) go by the
 * type, so an event's picture could be missing where its link is shared.
 *
 * Raster pictures only, told by their first bytes. Never SVG, HTML or anything else a browser could
 * run: what people store must not become a page on this origin (page-gate.ts).
 */
const starts = (b: Uint8Array, at: number, sig: number[]): boolean => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

export function pictureType(first: Uint8Array): string | null {
  if (starts(first, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(first, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(first, 0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts(first, 0, RIFF) && starts(first, 8, WEBP)) return 'image/webp';
  return null;
}
