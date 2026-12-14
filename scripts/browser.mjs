// Bundles scripts/browser.ts and runs it inside Electron. See that file.
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import electron from 'electron';

const outfile = 'dist/check/browser.cjs';
await build({ entryPoints: ['scripts/browser.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'], logLevel: 'warning' });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
process.exit(spawnSync(electron, [outfile, ...process.argv.slice(2)], { stdio: 'inherit', env }).status ?? 1);
