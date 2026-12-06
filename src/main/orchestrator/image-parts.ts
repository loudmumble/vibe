/**
 * image-parts.ts — helpers for pasted images riding on chat messages.
 *
 * A pasted image is stored on the user message as a base64 `contentParts`
 * entry. Two things must hold everywhere a message is handled:
 *   - engines pass `contentParts` on to the provider (otherwise the model never
 *     sees the image);
 *   - size estimates must not count the base64 data as text. A 1 MB screenshot
 *     is ~1.4 M characters of base64 but costs a vision model roughly a
 *     thousand tokens; counted as text it would make every size check think the
 *     context is full and trim or compact the very message carrying the image.
 *
 * For messages without images, messageCharSize() returns exactly
 * JSON.stringify(m).length, so text-only estimates are unchanged.
 */

/** Characters an image is counted as in size estimates (~1,200 tokens at 2.5 chars/token). */
export const IMAGE_ESTIMATE_CHARS = 3000;

interface ImagePartLike {
  type: 'image';
  source?: { data?: unknown };
}

function isImagePart(p: unknown): p is ImagePartLike {
  return !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'image';
}

/** Number of image parts on a message (0 when it has none). */
export function countImageParts(m: unknown): number {
  const parts = m && typeof m === 'object' ? (m as { contentParts?: unknown }).contentParts : undefined;
  return Array.isArray(parts) ? parts.filter(isImagePart).length : 0;
}

/** Serialized size of a message for budget estimates, with each image counted as IMAGE_ESTIMATE_CHARS. */
export function messageCharSize(m: unknown): number {
  const images = countImageParts(m);
  if (images === 0) return JSON.stringify(m)?.length ?? 0;
  const parts = (m as { contentParts: unknown[] }).contentParts;
  const withoutData = { ...(m as Record<string, unknown>), contentParts: parts.map((p) => (isImagePart(p) ? { type: 'image' } : p)) };
  return JSON.stringify(withoutData).length + images * IMAGE_ESTIMATE_CHARS;
}
