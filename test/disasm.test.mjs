// Disassembler: unit tests, and a differential test against ndisasm (nasm 2.16.03) over the ~13,800 instruction lines of
// the assembler's nasm test: every instruction is assembled, then disassembled by both, and the texts are compared after
// normalizing what is only style (size words like `byte`/`word`/`near`, `+0x5` vs `0x5`).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { disasm, disasmMem } from '../js/disasm.js';
import { skipUnless } from './helpers.mjs';
import { lines } from './instr_lines.mjs';

const dis = (bytes, ip = 0x100) => disasm((k) => bytes[k] ?? 0, ip);
const text = (src) => { const r = assemble(`org 100h\n${src}`, { syntax: 'nasm' }); assert.deepEqual(r.errors, []); return dis(r.bytes).text; };

describe('disassembler', () => {
  it('decodes common instructions (ndisasm syntax)', () => {
    assert.equal(text('mov ax, [bx+si+5]'), 'mov ax,[bx+si+0x5]');
    assert.equal(text('mov ax, [bp-3]'), 'mov ax,[bp-0x3]');
    assert.equal(text('mov byte [es:di], 7'), 'mov byte [es:di],0x7');
    assert.equal(text('add ax, -1'), 'add ax,byte -0x1');
    assert.equal(text('inc word [bx]'), 'inc word [bx]');
    assert.equal(text('int 21h'), 'int 0x21');
    assert.equal(text('cs xlat'), 'cs xlatb');
    assert.equal(text('rep movsb'), 'rep movsb');
    assert.equal(text('mov eax, [ebx+ecx*4+10]'), 'mov eax,[ebx+ecx*4+0xa]');
    assert.equal(text('jmp 1234h:5678h'), 'jmp 0x1234:0x5678');
    assert.equal(text('jmp far [bx]'), 'jmp far [bx]');
    assert.equal(text('jmp dword far [bx]'), 'jmp far dword [bx]');
    assert.equal(text('call dword [bx]'), 'call dword [bx]');
  });

  it('gives jump targets as absolute addresses and reports them', () => {
    const r = assemble('org 100h\nstart: jmp short there\n nop\nthere: call start\n jz near start', { syntax: 'nasm' });
    const j = dis(r.bytes);
    assert.deepEqual([j.text, j.len, j.target], ['jmp short 0x103', 2, 0x103]);
    const c = dis(r.bytes.slice(3), 0x103);
    assert.deepEqual([c.text, c.target], ['call 0x100', 0x100]);
    assert.deepEqual(dis(r.bytes.slice(6), 0x106).text, 'jz near 0x100');
    assert.deepEqual(dis([0xea, 0x78, 0x56, 0x34, 0x12]).far, [0x1234, 0x5678]);
  });

  it('shows unknown bytes as data, one byte at a time', () => {
    assert.deepEqual(dis([0x0f, 0x04]), { len: 1, text: 'db 0xf', mnem: 'db', bad: true });
    assert.equal(dis([0xff, 0xff]).text, 'db 0xff');
  });

  it('walks memory (disasmMem), wrapping within the segment', () => {
    const mem = new Uint8Array(0x100000);
    mem.set([0xb4, 0x09, 0xcd, 0x21, 0xc3], 0x10100);
    const out = disasmMem(mem, 0x1000, 0x100, 3);
    assert.deepEqual(out.map((x) => [x.ip, x.text]), [[0x100, 'mov ah,0x9'], [0x102, 'int 0x21'], [0x104, 'ret']]);
    mem.set([0x90], 0x1ffff);
    assert.equal(disasmMem(mem, 0x1000, 0xffff, 2)[1].ip, 0, 'IP wraps at 64 KB');
  });
});

// only style differs: sizes, distances, a plus sign on immediates, `dword` inside 32-bit addresses
const norm = (t) => t.toLowerCase()
  .replace(/\b(byte|word|dword|qword|oword|short|near) /g, '')
  .replace(/(^|[ ,])\+0x/g, '$10x')
  .replace(/\s+/g, ' ').trim();

// Known differences (ndisasm decodes these differently, by design or as undocumented aliases)
const KNOWN = [
  /^wait \S/, // ndisasm takes wait (9Bh) as a prefix of the next instruction; it is an instruction of its own
  /\bxmm(8|9|1[0-5])\b/, // ndisasm 2.16 shows some SSE memory operands as xmm8-15 (registers 16/32-bit code doesn't have)
];

describe('disassembler vs ndisasm', { skip: skipUnless('ndisasm', ['-v']) }, () => {
  for (const bits of [16, 32]) it(`decodes every instruction of the assembler test like ndisasm (${bits}-bit code)`, () => {
    const starts = [], blob = [];
    for (const l of lines) {
      if (/^(db|dw|dd|dq|dt)\b/.test(l)) continue;
      const r = assemble(`bits ${bits}\ntarget equ 0x234\norg 0x100\n${l}`, { syntax: 'nasm' });
      if (!r.ok || !r.bytes.length) continue;
      starts.push({ off: blob.length, line: l, len: r.bytes.length });
      blob.push(...r.bytes);
    }
    const dir = mkdtempSync(join(tmpdir(), 'pocketasm-disasm-'));
    const f = join(dir, 'a.bin');
    writeFileSync(f, Uint8Array.from(blob));
    const out = execFileSync('ndisasm', ['-b', String(bits), '-o', '0x100', f], { maxBuffer: 64 * 1024 * 1024 }).toString();
    const ref = new Map();
    for (const row of out.split(/\r?\n/)) {
      const m = /^([0-9A-F]{8})\s+([0-9A-F]+)\s+(.*)$/.exec(row);
      if (m) ref.set(parseInt(m[1], 16) - 0x100, { text: m[3].trim(), len: m[2].length / 2 });
    }
    const diffs = [];
    let compared = 0;
    for (const s of starts) {
      const want = ref.get(s.off);
      if (!want) continue; // ndisasm got out of step at an instruction before (that one is reported)
      const mine = disasm((k) => blob[s.off + k] ?? 0, (0x100 + s.off) & (bits === 32 ? 0xffffffff : 0xffff), { bits });
      compared++;
      if (mine.len !== s.len) diffs.push(`${s.line}: length ${mine.len}, assembled ${s.len} (${mine.text})`);
      else if (norm(mine.text) !== norm(want.text) && !KNOWN.some((k) => k.test(want.text))) diffs.push(`${s.line}: mine '${mine.text}', ndisasm '${want.text}'`);
    }
    assert.ok(compared > starts.length * 0.95, `only ${compared} of ${starts.length} compared`);
    assert.equal(diffs.length, 0, `${diffs.length} differences:\n` + diffs.slice(0, Number(process.env.DIFFS || 60)).join('\n'));
  });
});
