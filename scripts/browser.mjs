// Bundles scripts/browser.ts and runs it inside Electron. See that file.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import electron from 'electron';

// Not in dist/: what lies there is what gets packaged.
const folder = mkdtempSync(join(tmpdir(), 'halo-check-'));
const outfile = join(folder, 'browser.cjs');
await build({ entryPoints: ['scripts/browser.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'], logLevel: 'warning' });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const { status } = spawnSync(electron, [outfile, ...process.argv.slice(2)], { stdio: 'inherit', env });
rmSync(folder, { recursive: true, force: true });
process.exit(status ?? 1);
