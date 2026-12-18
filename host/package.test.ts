// What package.json promises about Node, held against what the tools in it ask for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

interface Manifest {
  engines?: { node?: string };
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
}

const manifest = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Manifest;
const numbers = (version: string) => [0, 1, 2].map((i) => Number(version.split('.')[i] ?? 0)) as [number, number, number];
const atLeast = (version: string, least: string) => {
  const [a, b] = [numbers(version), numbers(least)];
  const i = a.findIndex((n, at) => n !== b[at]);
  return i < 0 || a[i]! > b[i]!;
};

/** The two shapes the ranges here come in: `^22.13.0` and `>=24`. Anything else fails the test instead of passing it. */
function accepts(range: string, version: string): boolean {
  return range.split('||').some((part) => {
    const [, sign, least] = /^\s*(\^|>=)\s*(\d+(?:\.\d+){0,2})\s*$/.exec(part) ?? assert.fail(`a range this test cannot read: ${range}`);
    return atLeast(version, least!) && (sign === '>=' || numbers(version)[0] === numbers(least!)[0]);
  });
}

test('every tool here runs on the oldest Node that is promised', () => {
  const own = manifest('../package.json');
  const promised = own.engines!.node!;
  const oldest = promised.split('||').map((part) => part.replace(/[^\d.]/g, ''));
  const refusing = Object.keys({ ...own.dependencies, ...own.devDependencies }).flatMap((name) => {
    const wants = manifest(`../node_modules/${name}/package.json`).engines?.node;
    return wants ? oldest.filter((version) => !accepts(wants, version)).map((version) => `${name} wants ${wants}, not ${version}`) : [];
  });
  assert.deepEqual(refusing, []);
  // Node's own page on TypeScript: on by default from 22.18.0 and 23.6.0, and the tests are TypeScript run as it is.
  // 22.18 is not promised: on it the tests of turns never finished in CI, and why is not known yet.
  for (const version of oldest) assert.ok(accepts('^22.18.0 || >=23.6.0', version), version);
});
