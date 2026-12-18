import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * What Halo or a command says, with this computer's folders as a model is told them: the bot's box is `.`
 * and the user's own folder `~`, which Halo's tools take back. The account's name is in both, and the model
 * is somebody else's server. Any way a path is written: either slash, a backslash doubled as JSON has it.
 */
export function unnamed(text: string, box?: string): string {
  // Each as it was given and as the system spells it: a folder named in 8.3 form is printed in full by PowerShell.
  const spellings = (dir: string) => [dir, ...(() => { try { return [realpathSync.native(dir)]; } catch { return []; } })()];
  const own = box ? spellings(box) : [];
  let out = text;
  for (const [folder, short] of [...own.map((dir) => [dir, '.'] as const), ...spellings(homedir()).map((dir) => [dir, '~'] as const)]) {
    const steps = folder.replace(/[\\/]+$/, '').split(/[\\/]+/).map((step) => step.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    out = out.replace(new RegExp(`${steps.join(String.raw`(?:\\\\|[\\/])`)}(?![\\p{L}\\p{N}_-])`, 'giu'), short);
  }
  return out;
}
