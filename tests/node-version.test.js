// An older Node must be told to update, not shown a SyntaxError from code it cannot parse.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const BIN = join(ROOT, pkg.bin['vike-data']);
const env = { ...process.env, CI: '1', VIKE_NO_TELEMETRY: '1' };

function runAs(version) {
  const versions = `{...process.versions,node:'${version}'}`;
  const fake = `Object.defineProperty(process,'versions',{value:${versions}})`;
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(fake)}`, BIN, '--version'], {
    encoding: 'utf8', env,
  });
}

describe('the installed command on an old Node', () => {
  it.each(['12.22.3', '20.19.0', '22.11.0'])('Node %s: says which version it needs and exits 1', (version) => {
    const r = runAs(version);
    expect(r.stderr).toBe(`vike-data needs Node.js 22.12 or newer, this is ${version}. Update it from https://nodejs.org\n`);
    expect(r.stdout).toBe('');
    expect(r.status).toBe(1);
  });

  it.each(['22.12.0', '23.0.0'])('Node %s: runs', (version) => {
    expect(runAs(version).stdout.trim()).toBe(pkg.version);
  });

  it('names the version package.json asks for', () => {
    expect(pkg.engines.node).toBe('>=22.12.0');
  });

  it('the first file has a shebang, no static import and no syntax newer than Node 12', () => {
    const src = readFileSync(BIN, 'utf8');
    expect(src.split('\n', 1)[0]).toBe('#!/usr/bin/env node');
    expect(src).not.toMatch(/^\s*(import\s[^(]|export\s)|\?\?|\?\./m);
  });

  it('runs on this Node', () => {
    expect(execFileSync(process.execPath, [BIN, '--version'], { encoding: 'utf8', env }).trim()).toBe(pkg.version);
  });
});
