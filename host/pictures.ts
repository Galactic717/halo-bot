// Pictures in a conversation: kept as paths, turned into data only on the way to the model.
import { fstatSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { withBoxFile } from './boxfile.ts';
import { isInside, unnamed } from './policy.ts';
import type { ChatMessage } from './provider.ts';

export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

/**
 * Turns the paths a message carries into pictures, at the last moment. The history holds paths: one
 * screenshot inlined there was megabytes of base64 in a file that is read back on every start.
 *
 * A path that was in the box when the bot looked at it is opened again here, steps or days later, so it
 * is held to being in the box once more.
 */
export async function withPictures(message: ChatMessage, sees: boolean, box: string): Promise<ChatMessage> {
  if (!message.images?.length) return message;
  const { images, ...rest } = message;
  const shown = sees ? (await Promise.all(images.map((path) => imageDataUrl(path, box)))).filter((url): url is string => Boolean(url)) : [];
  if (shown.length) return { ...rest, images: shown };
  return { ...rest, content: `${rest.content}\n[${images.length === 1 ? 'a picture' : `${images.length} pictures`} you cannot see: ${images.map((p) => (p.startsWith('data:') ? 'inline' : unnamed(p, box))).join(', ')}]` };
}

async function imageDataUrl(path: string, box: string): Promise<string | null> {
  // Histories written before this held the picture itself.
  if (path.startsWith('data:')) return path;
  const type = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!type) return null;
  try {
    const data = isInside(box, path)
      ? await withBoxFile(box, path, 'r', (file) => (fstatSync(file).size > MAX_IMAGE_BYTES ? null : readFileSync(file)))
      : statSync(path).size > MAX_IMAGE_BYTES ? null : readFileSync(path);
    return data && `data:${type};base64,${data.toString('base64')}`;
  } catch {
    return null;
  }
}
