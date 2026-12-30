// Shared helpers for the node:test suites (not a test file itself).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';

/**
 * True if `cmd` can be started (it may still exit with an error code, e.g. fasm without arguments). nasm and ndisasm have
 * to be a 2.x: NASM 3 encodes and names instructions differently (docs/dev/workflow.md).
 */
export function hasCommand(cmd, args = []) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return !r.error && !(/^n(disasm|asm)$/.test(cmd) && !/\b2\.\d/.test(/version\s+\S+|ndisasm\s+\d\S+/i.exec(r.stdout + r.stderr)?.[0] ?? '2.0'));
}

/** `skip` option for describe/it: a reason string when the tool is missing, false otherwise. */
export const skipUnless = (cmd, args = []) => (hasCommand(cmd, args) ? false : `${cmd} is not installed${/^n(disasm|asm)$/.test(cmd) ? ' (or not a 2.x, see docs/dev/workflow.md)' : ''}`);

export const FASM = process.env.FASM || 'fasm';

/** The bytes a real assembler makes from `src`, as hex: `cmd ...args output input` (nasm) or `cmd input output` (fasm). */
export function reference(cmd, args, src) {
  const dir = mkdtempSync(join(tmpdir(), 'ref-')), a = join(dir, 'a.asm'), b = join(dir, 'a.bin');
  writeFileSync(a, src + '\n');
  const r = spawnSync(cmd, args.length ? [...args, b, a] : [a, b], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout + src);
  return readFileSync(b).toString('hex');
}

export const hex = (r) => [...r.bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');
export const hexs = (a) => a.slice(0, 24).map((b) => b.toString(16).padStart(2, '0')).join(' ') + (a.length > 24 ? ' ...' : '');

/** Assemble and assert that there are no errors. */
export function ok(src, opts) {
  const r = assemble(src, opts);
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors) + '\n' + src);
  return r;
}

/** Assemble, load into a fresh Machine and run it for `budget` instructions. */
export function run(src, { budget = 2_000_000, setup, load } = {}) {
  const r = ok(src);
  const m = new Machine();
  m.load(r.bytes, r.org, load);
  setup?.(m);
  const res = m.run(budget);
  return { m, res, r };
}

/** A built-in snippet wrapped into an assemblable program (COM header unless it has its own org). */
export const snippetProgram = (s) =>
  (/^\s*org\b/m.test(s.code) ? s.code : 'bits 16\norg 100h\n' + s.code) + (s.needs.length ? '\n' + s.needs.map((n) => `${n} dd 0`).join('\n') + '\n' : '');
