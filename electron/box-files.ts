// What a bot has made: the files in its box, for the pane beside the chat.
import { dialog, shell, type BrowserWindow } from 'electron';
import { copyFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import type { Store } from '../host/store';
import { fileKind } from '../host/tools/core';
import type { BoxFile, BoxFileBody } from '../host/types';
import { openFile, type guardedHandle } from './window-guard';

/** Halo's own things in there, and folders a person is not looking for when they ask what was made. */
const NOT_SHOWN = new Set(['reference', 'node_modules', '__pycache__', 'venv']);
const MOST_FILES = 500;
const PREVIEW_BYTES = 256 * 1024;
const PREVIEW_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };

async function listBox(box: string): Promise<BoxFile[]> {
  const found: BoxFile[] = [];
  const folders = [box];
  // Breadth first, so the limit cuts off what is buried deepest.
  for (let folder = folders.shift(); folder && found.length < MOST_FILES; folder = folders.shift()) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink() || entry.name === 'node_modules' || (folder === box && NOT_SHOWN.has(entry.name))) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(path);
      else {
        const info = await stat(path).catch(() => null);
        if (info) found.push({ path: relative(box, path).replaceAll('\\', '/'), size: info.size, at: info.mtimeMs });
      }
    }
  }
  return found.sort((a, b) => b.at - a.at).slice(0, MOST_FILES);
}

export function registerBoxFiles(handle: ReturnType<typeof guardedHandle>, store: Store, window: () => BrowserWindow | null) {
  /** A path the renderer names, as a real file in that bot's box and nowhere else. */
  const inBox = (agentId: string, path: string): string => {
    const box = realpathSync(store.boxDir(agentId));
    const full = realpathSync(resolve(box, path));
    if (!full.startsWith(box + sep)) throw new Error('That file is not in the box.');
    return full;
  };

  handle('halo:files', (_e, agentId: string) => listBox(store.boxDir(agentId)));

  handle('halo:file.read', (_e, agentId: string, path: string): BoxFileBody => {
    const full = inBox(agentId, path);
    const { size } = statSync(full);
    const type = IMAGES[extname(full).toLowerCase()];
    if (type) return size > PREVIEW_IMAGE_BYTES ? { kind: 'other' } : { kind: 'image', dataUrl: `data:${type};base64,${readFileSync(full).toString('base64')}` };
    if (fileKind(full) !== 'text') return { kind: 'other' };
    const text = readFileSync(full).subarray(0, PREVIEW_BYTES).toString('utf8').replace(/^\uFEFF/, '');
    return { kind: 'text', text, cut: size > PREVIEW_BYTES };
  });

  handle('halo:file.open', (_e, agentId: string, path: string) => openFile(inBox(agentId, path)));
  handle('halo:file.reveal', (_e, agentId: string, path: string) => shell.showItemInFolder(inBox(agentId, path)));
  handle('halo:file.saveAs', async (_e, agentId: string, path: string) => {
    const full = inBox(agentId, path);
    const win = window();
    if (!win) return null;
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: basename(full) });
    if (canceled || !filePath) return null;
    copyFileSync(full, filePath);
    return filePath;
  });
}
