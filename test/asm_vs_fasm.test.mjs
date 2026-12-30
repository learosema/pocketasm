// Differential test: assemble ~13,400 one-line programs with fasm and with js/asm.js and compare the bytes.
// Set FASM=/path/to/fasm if fasm is not on the PATH.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skipUnless, FASM, ok, hex } from './helpers.mjs';
import { makeTool, compareLines, compareJumps, formatDiffs } from './differential.mjs';
import { lines as nasmLines } from './instr_lines.mjs';
import { SIMD_BY_MN } from '../js/simd.js';

const r8 = ['al','cl','dl','bl','ah','ch','dh','bh'];
const r16 = ['ax','cx','dx','bx','sp','bp','si','di'];
const r32 = ['eax','ecx','edx','ebx','esp','ebp','esi','edi'];
const sr = ['es','cs','ss','ds','fs','gs'];
const mems = ['[bx]','[bx+si]','[bx+di+5]','[bp]','[bp+si]','[bp+di-3]','[si]','[di+300]','[1234h]','[target]','[target+2]','[es:di]','[cs:bx+1]','[ds:bp]','[fs:si]',
  '[eax]','[ebx+ecx*4+10]','[esp]','[esp+8]','[ebp]','[ebp+4]','[eax*2+100]','[eax+eax*8]','[edi+200000]','[esi+ebp]','[1234567h]','[gs:ecx]'];
const imms = ['0','1','5','127','128','255','256','-1','-128','-129','1000','32767','65535','0x1234','target'];
const lines = new Set();
const add = (s) => lines.add(s);

const alu = ['add','or','adc','sbb','and','sub','xor','cmp'];
for (const op of alu) {
  for (const a of r8) for (const b of [r8[0], r8[3], r8[5]]) add(`${op} ${a}, ${b}`);
  for (const a of r16) for (const b of [r16[0], r16[3], r16[6]]) add(`${op} ${a}, ${b}`);
  for (const a of r32) for (const b of [r32[0], r32[7]]) add(`${op} ${a}, ${b}`);
  for (const m of mems) {
    add(`${op} al, byte ${m}`); add(`${op} ax, word ${m}`); add(`${op} ebx, dword ${m}`); add(`${op} cl, ${m}`); add(`${op} dx, ${m}`);
    add(`${op} byte ${m}, bl`); add(`${op} word ${m}, si`); add(`${op} dword ${m}, edx`);
    for (const i of ['0','5','127','128','200','-1','-128','1000','target']) { add(`${op} byte ${m}, ${['target'].includes(i)||Math.abs(+i)>255?'1':i}`); add(`${op} word ${m}, ${i}`); add(`${op} dword ${m}, ${i}`); }
  }
  for (const i of imms) { for (const r of ['al','cl']) if (Math.abs(+i)<=255||isNaN(+i)) add(`${op} ${r}, ${isNaN(+i)?'1':i}`); for (const r of ['ax','bx','si']) add(`${op} ${r}, ${i}`); for (const r of ['eax','ecx']) add(`${op} ${r}, ${i}`); }
}
for (const a of r8) for (const b of r8) add(`mov ${a}, ${b}`);
for (const a of r16) { for (const b of r16) add(`mov ${a}, ${b}`); for (const i of imms) add(`mov ${a}, ${i}`); for (const s of sr) { add(`mov ${a}, ${s}`); add(`mov ${s}, ${a}`); } }
for (const a of r32) { for (const i of imms) add(`mov ${a}, ${i}`); add(`mov ${a}, ${r32[3]}`); add(`mov ${a}, ds`); add(`mov ds, ${a}`); }
for (const a of r8) for (const i of ['0','1','255','-1','target']) add(`mov ${a}, ${i==='target'?'1':i}`);
for (const m of mems) {
  for (const r of ['al','bl','ax','cx','eax','edx']) { add(`mov ${r}, ${m}`); add(`mov ${m}, ${r}`); }
  for (const i of ['0','1','255','1000','target']) { add(`mov byte ${m}, ${i==='target'||i==='1000'?'1':i}`); add(`mov word ${m}, ${i}`); add(`mov dword ${m}, ${i}`); }
  for (const s of sr) { add(`mov ${m}, ${s}`); if (s!=='cs') add(`mov ${s}, word ${m}`); }
  add(`lea ax, ${m}`); add(`lea edx, ${m}`); add(`lea di, ${m}`);
  add(`les bx, ${m}`); add(`lds si, ${m}`); add(`lss sp, ${m}`); add(`lfs di, ${m}`); add(`lgs ax, ${m}`);
  add(`push word ${m}`); add(`pop word ${m}`); add(`push dword ${m}`); add(`pop dword ${m}`);
  for (const op of ['inc','dec','not','neg','mul','imul','div','idiv']) { add(`${op} byte ${m}`); add(`${op} word ${m}`); add(`${op} dword ${m}`); }
  add(`test ${m}, al`); add(`test ${m}, bx`); add(`test byte ${m}, 5`); add(`test word ${m}, 1000`); add(`test word ${m}, 5`);
  add(`xchg ${m}, cl`); add(`xchg ${m}, dx`); add(`xchg cl, ${m}`);
  for (const s of ['shl','shr','sar','rol','ror','rcl','rcr']) { add(`${s} byte ${m}, 1`); add(`${s} word ${m}, cl`); add(`${s} dword ${m}, 3`); }
  add(`imul bx, ${m}`); add(`imul ebx, ${m}`); add(`imul cx, ${m}, 5`); add(`imul cx, ${m}, 1000`); add(`imul edx, ${m}, 7`);
  add(`movzx ax, byte ${m}`); add(`movzx eax, byte ${m}`); add(`movzx eax, word ${m}`); add(`movsx bx, byte ${m}`); add(`movsx esi, word ${m}`);
  add(`setz byte ${m}`); add(`setnle byte ${m}`); add(`cmovz ax, ${m}`); add(`bt word ${m}, ax`); add(`bt word ${m}, 3`); add(`bts dword ${m}, 31`);
  add(`bsf ax, ${m}`); add(`bsr eax, ${m}`); add(`shld word ${m}, bx, 3`); add(`shrd dword ${m}, ecx, cl`);
  add(`jmp word ${m}`); add(`call word ${m}`); add(`jmp far dword ${m}`); add(`call far dword ${m}`);
}
for (const r of r16) { add(`push ${r}`); add(`pop ${r}`); add(`inc ${r}`); add(`dec ${r}`); add(`xchg ax, ${r}`); add(`xchg ${r}, ax`); add(`xchg bx, ${r}`); for (const op of ['not','neg','mul','imul','div','idiv']) add(`${op} ${r}`); add(`jmp ${r}`); add(`call ${r}`); add(`test ${r}, ${r}`); add(`test ${r}, 1000`);  add(`imul ${r}, bx`); add(`imul ${r}, 5`); add(`imul ${r}, bx, 300`); add(`movzx ${r}, al`); add(`movsx ${r}, bl`); add(`bt ${r}, 4`); add(`bt ${r}, bx`); add(`bsf ${r}, bx`); add(`bsr ${r}, si`);}
for (const r of r32) { add(`push ${r}`); add(`pop ${r}`); add(`inc ${r}`); add(`dec ${r}`); add(`xchg eax, ${r}`); add(`bswap ${r}`); add(`movzx ${r}, bl`); add(`movzx ${r}, cx`); add(`movsx ${r}, dl`); add(`imul ${r}, ebx`); add(`imul ${r}, ${r}, 100`); add(`imul ${r}, 5`); }
for (const r of r8) { add(`inc ${r}`); add(`dec ${r}`); add(`not ${r}`); add(`neg ${r}`); add(`mul ${r}`); add(`div ${r}`); add(`test ${r}, ${r}`); add(`test ${r}, 7`); add(`setnz ${r}`); add(`xchg ${r}, bl`); for (const s of ['shl','shr','sar','rol','ror','rcl','rcr']) { add(`${s} ${r}, 1`); add(`${s} ${r}, cl`); add(`${s} ${r}, 5`); } }
for (const r of r16) for (const s of ['shl','shr','sar','rol','ror','rcl','rcr']) { add(`${s} ${r}, 1`); add(`${s} ${r}, cl`); add(`${s} ${r}, 5`); add(`${s} e${r}, 1`); }
for (const s of ['es','ss','ds','fs','gs']) { add(`push ${s}`); add(`pop ${s}`); } add('push cs');
for (const i of ['0','5','127','128','-1','-128','1000','65535','target']) { add(`push ${i}`); add(`push word ${i}`); add(`push dword ${i}`); }
for (const i of ['0','1','60h','255']) { add(`in al, ${i}`); add(`in ax, ${i}`); add(`in eax, ${i}`); add(`out ${i}, al`); add(`out ${i}, ax`); add(`out ${i}, eax`); }
add('in al, dx'); add('in ax, dx'); add('out dx, al'); add('out dx, ax'); add('out dx, eax'); add('in eax, dx');
for (const i of ['0','3','16','21h','255']) add(`int ${i}`);
for (const m of ['nop','hlt','cmc','clc','stc','cli','sti','cld','std','cbw','cwde','cwd','cdq','sahf','lahf','pushf','popf','pushfd','popfd','pusha','popa','pushad','popad','leave','xlatb','aaa','aas','daa','das','int3','into','iret','iretd','ret','retf','aam','aad','movsb','movsw','movsd','cmpsb','cmpsw','stosb','stosw','stosd','lodsb','lodsw','scasb','scasw','insb','insw','outsb','outsw','rdtsc','ud2','salc','wait'])
  add(m);
add('ret 4'); add('retf 8'); add('aam 16'); add('aad 16'); add('enter 8, 0'); add('enter 100, 2');
for (const p of ['rep','repe','repne']) for (const m of ['movsb','movsw','stosb','stosw','lodsb','cmpsb','scasb','insb','outsb','movsd','stosd']) add(`${p} ${m}`);
add('lock inc word [bx]');
add('db 1, 2, 3'); add('dw 1234h, -1'); add('dd 12345678h'); add("db 'abc', 0"); add('db 10 dup (0)'); add('dw 5 dup(1,2)'); add("dw 'AB'"); add('db ?'); add('dd 1234h:5678h'.replace(':',':'));
// jumps with a known label (short/near selection)
for (const c of ['jmp','call','jz','jnz','jc','jnc','jo','jb','jae','jbe','ja','js','jns','jp','jnp','jl','jge','jle','jg','loop','loope','loopne','jcxz'])
  add(`${c} target`);
add('jmp short target'); add('jmp near target'); add('jmp $'); add('jz $+4'); add('call $+3');
add('jmp 1234h:5678h'); add('call 1234h:5678h');
// 64-bit expressions (round 7): exact; shr rounds toward zero
for (const e of ['1 shl 60', '(1 shl 63) - 1', '1 shl 63', '(1 shl 63) shr 4', '0ffffffffh * 0ffffffffh', '123456789abcdef0h xor 0ffh', '0ffffffffffffffffh',
  '100000000h or 1', 'not 0', '12345678901234567890', '-9223372036854775808', '0fedcba9876543210h and 0000ffff0000ffffh', '-1 shr 1', '-8 shr 1', '-1 shr 60'])
  add(`dq ${e}`);
add('mov eax, (100000000h or 5) and 0ffffffffh'); add('mov eax, 123456789h shr 4');

const jumpLines = [...lines].filter((l) => /^(jmp|call|j[a-z]+|loop[a-z]*) (short |near )?(target|\$.*)$|^j(mp|z) \$/.test(l));
const arr = [...lines].filter((l) => !jumpLines.includes(l));

const fasm = makeTool({
  name: 'fasm', cmd: FASM, args: (f, o) => [f, o],
  header: ['use16', 'target = 0x234', 'org 0x100'], mineHeader: ['target = 0x234', 'org 0x100'],
});

const fasm32 = makeTool({
  name: 'fasm32', cmd: FASM, args: (f, o) => [f, o],
  header: ['use32', 'target = 0x234', 'org 0x100'], mineHeader: ['use32', 'target = 0x234', 'org 0x100'],
});

// MMX, SSE, SSE2: the lines of the nasm test (generated from js/simd.js); fasm calls a 16-byte operand dqword
const simdLines = [...nasmLines].filter((l) => SIMD_BY_MN.has(l.split(' ')[0]));
const toFasm = (l) => l.replace(/\boword\b/g, 'dqword');
const fasmSimd = makeTool({ name: 'fasm', cmd: FASM, args: (f, o) => [f, o], header: ['use16', 'org 0x100'], mineHeader: ['org 0x100'], toRef: toFasm });
const fasmSimd32 = makeTool({ name: 'fasm32', cmd: FASM, args: (f, o) => [f, o], header: ['use32', 'org 0x100'], mineHeader: ['use32', 'org 0x100'], toRef: toFasm });

describe('assembler vs fasm (instruction variants)', { skip: skipUnless(FASM) }, () => {
  for (const [tool, what] of [[fasmSimd, ''], [fasmSimd32, ' in 32-bit code']]) it(`encodes ${simdLines.length} MMX/SSE/SSE2 instructions like fasm${what}`, () => {
    const r = compareLines(tool, simdLines.map((l) => l));
    assert.ok(r.total > simdLines.length * 0.9, `only ${r.total} of ${simdLines.length} lines compared, ${r.rejected} rejected by fasm`);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
  });

  it('takes pword and fword (and dword) for far pointers like fasm', () => {
    const mems = ['[bx]', '[target]', '[es:di+4]', '[eax*2+4]'];
    const list = mems.flatMap((m) => [...['jmp', 'call'].flatMap((op) => ['pword', 'fword', 'far pword', 'far fword', 'far dword', 'far', 'dword', 'near dword'].map((s) => `${op} ${s} ${m}`)),
      `les eax, pword ${m}`, `lfs ebx, fword ${m}`, `lgdt pword ${m}`, `lidt fword ${m}`, `sgdt pword ${m}`]).concat(['jmp', 'call'].flatMap((op) => ['pword 8:12345678h', 'far fword 8:100h', 'dword 8:100h', 'far dword 8:target', 'dword 8:-1', '8:0FFFFh', 'far 8:target'].map((s) => `${op} ${s}`)));
    for (const tool of [fasm, fasm32]) {
      const r = compareLines(tool, list);
      assert.equal(r.total, list.length);
      assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
    }
  });

  it(`encodes ${arr.length} instructions like fasm`, () => {
    const r = compareLines(fasm, arr);
    assert.ok(r.total > arr.length * 0.9, `only ${r.total} of ${arr.length} lines compared, ${r.rejected} rejected by fasm`);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
  });

  it('assembles times like fasm', () => {
    const src = 'use16\norg 100h\nstart: times 3 inc ax\nx: times 2 dw 1234h\ntimes 2 rep movsb\ntimes 2 times 2 nop\ntimes 2 mov ax, 5\ntimes 40h-($-$$) db 0FFh\njmp start\n';
    const dir = mkdtempSync(join(tmpdir(), 'times-'));
    writeFileSync(join(dir, 't.asm'), src);
    const res = spawnSync(FASM, [join(dir, 't.asm'), join(dir, 't.bin')], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const r = ok(src);
    assert.equal(hex(r), hex({ bytes: readFileSync(join(dir, 't.bin')) }));
  });

  it(`picks the same jump sizes as fasm (${jumpLines.length} jumps × 4 distances)`, () => {
    const r = compareJumps(fasm, jumpLines);
    assert.ok(r.total > 0);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
  });

  it(`encodes the ${arr.length} instructions like fasm in 32-bit code (use32)`, () => {
    const r = compareLines(fasm32, arr);
    assert.ok(r.total > arr.length * 0.9, `only ${r.total} of ${arr.length} lines compared, ${r.rejected} rejected by fasm`);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
  });

  it('picks the same jump sizes as fasm in 32-bit code (use32)', () => {
    const r = compareJumps(fasm32, jumpLines);
    assert.ok(r.total > 0);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'fasm'));
  });
});
