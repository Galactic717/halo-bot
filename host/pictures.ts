// Pictures in a conversation: kept as paths, turned into data only on the way to the model.
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { ChatMessage } from './provider.ts';

export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

/**
 * Turns the paths a message carries into pictures, at the last moment. The history holds paths: one
 * screenshot inlined there was megabytes of base64 in a file that is read back on every start.
 */
export function withPictures(message: ChatMessage, sees: boolean): ChatMessage {
  if (!message.images?.length) return message;
  const { images, ...rest } = message;
  const shown = sees ? images.map(imageDataUrl).filter((url): url is string => Boolean(url)) : [];
  if (shown.length) return { ...rest, images: shown };
  return { ...rest, content: `${rest.content}\n[${images.length === 1 ? 'a picture' : `${images.length} pictures`} you cannot see: ${images.map((p) => (p.startsWith('data:') ? 'inline' : p)).join(', ')}]` };
}

function imageDataUrl(path: string): string | null {
  // Histories written before this held the picture itself.
  if (path.startsWith('data:')) return path;
  const type = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!type) return null;
  try {
    if (statSync(path).size > MAX_IMAGE_BYTES) return null;
    return `data:${type};base64,${readFileSync(path).toString('base64')}`;
  } catch {
    return null;
  }
}
