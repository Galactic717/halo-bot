import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * What Halo or a command says, with this computer's folders as a model is told them: the bot's box is `.`
 * and the user's own folder `~`, which Halo's tools take back. The account's name is in both, and the model
 * is somebody else's server. Any way a path is written: either slash, a backslash doubled as JSON has it or
 * doubled twice when JSON is put in JSON, and each step as a file:// address spells it (`John%20Doe`).
 * `whoami` and `icacls` name the account as DOMAIN\user; that is `<account>`.
 */
export function unnamed(text: string, box?: string): string {
  // Each as it was given and as the system spells it: a folder named in 8.3 form is printed in full by PowerShell.
  const spellings = (dir: string) => [dir, ...(() => { try { return [realpathSync.native(dir)]; } catch { return []; } })()];
  const own = box ? spellings(box) : [];
  const escape = (step: string) => step.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Each letter as it is or as an address encodes it. Encoders differ: Node writes `~` as %7E, encodeURIComponent does not.
  const anyForm = (step: string) =>
    [...step].map((ch) => `(?:${escape(ch)}|${[...new TextEncoder().encode(ch)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')})`).join('');
  let out = text;
  for (const [folder, short] of [...own.map((dir) => [dir, '.'] as const), ...spellings(homedir()).map((dir) => [dir, '~'] as const)]) {
    const steps = folder.replace(/[\\/]+$/, '').split(/[\\/]+/).map(anyForm);
    out = out.replace(new RegExp(`${steps.join(String.raw`(?:\\{1,4}|/|%5c|%2f)`)}(?![\\p{L}\\p{N}_-])`, 'giu'), short);
  }
  const { USERDOMAIN: domain, USERNAME: user } = process.env;
  if (domain && user) out = out.replace(new RegExp(`${escape(domain)}(?:\\\\{1,4})${escape(user)}(?![\\p{L}\\p{N}_-])`, 'giu'), '<account>');
  return out;
}
