// Differential test: assemble many one-line programs with nasm and with js/asm.js
import { assemble } from '../js/asm.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'asmtest-'));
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

const jumpLines = [...lines].filter((l) => /^(jmp|call|j[a-z]+|loop[a-z]*) (short |near )?(target|\$.*)$|^j(mp|z) \$/.test(l));
const arr = [...lines].filter((l) => !jumpLines.includes(l));
const nasmText = (s) => s
  .replace(/^(jmp|call) far dword (\[.*\])$/, '$1 far $2')
  .replace(/^(jmp|call) (\d+h):(\d+h)$/, '$1 0x$2:0x$3')
  .replace(/^dd 1234h:5678h$/, 'dd 0x56781234');
const hexs = (a) => a.slice(0, 24).map((b) => b.toString(16).padStart(2, '0')).join(' ') + (a.length > 24 ? ' ...' : '');
let bad = 0, total = 0, nasmRejected = 0;
const diffs = [];
const MARK = 'ASMT';
const chunk = 300;
function runChunk(part) {
  const nsrc = ['bits 16', 'target equ 0x234', 'org 0x100'];
  const msrc = ['target equ 0x234', 'org 0x100'];
  part.forEach((l) => { nsrc.push(nasmText(l), `db '${MARK}'`); msrc.push(l, `db '${MARK}'`); });
  
  writeFileSync(join(dir, 'a.asm'), nsrc.join('\n') + '\n');
  try { execFileSync('nasm', ['-f', 'bin', join(dir, 'a.asm'), '-o', join(dir, 'a.bin')], { stdio: 'pipe' }); }
  catch (e) { return false; }
  const bin = [...readFileSync(join(dir, 'a.bin'))];
  const mine = assemble(msrc.join('\n'), { syntax: 'nasm' });
  const marker = [...MARK].map((c) => c.charCodeAt(0));
  let pos = 0;
  part.forEach((l, i) => {
    let end = pos;
    while (end < bin.length && !marker.every((m, j) => bin[end + j] === m)) end++;
    const nb = bin.slice(pos, end);
    pos = end + 4;
    const lineNo = 3 + i * 2;
    const mb = mine.stmts.filter((s) => s.line === lineNo).flatMap((s) => s.bytes);
    const er = mine.errors.filter((e) => e.line === lineNo);
    total++;
    if (er.length) { bad++; diffs.push(`${l}\n    mine: ERROR ${er[0].msg}\n    nasm: ${hexs(nb)}`); return; }
    if (nb.length !== mb.length || nb.some((b, j) => b !== mb[j])) { bad++; diffs.push(`${l}\n    mine: ${hexs(mb)}\n    nasm: ${hexs(nb)}`); }
  });
  return true;
}
for (let off = 0; off < arr.length; off += chunk) {
  const part = arr.slice(off, off + chunk);
  if (!runChunk(part)) {
    // some line was rejected by nasm: retry line by line and skip the rejected ones
    for (const l of part) if (!runChunk([l])) nasmRejected++;
  }
}
console.log(`compared ${total} instructions, ${bad} differ, ${nasmRejected} rejected by nasm`);
const limit = +(process.argv[2] || 60);
const filt = process.argv[3];
console.log(diffs.filter((d) => !filt || d.startsWith(filt)).slice(0, limit).join('\n'));

// jumps: each in its own program with the label right behind it and one with a far label
{
  let jb = 0, jt = 0;
  for (const l of jumpLines) for (const gap of [0, 3, 130, 300]) {
    const pad = gap ? `times ${gap} db 0x90\n` : '';
    const ns = `bits 16\norg 0x100\n${nasmText(l)}\n${pad}target: db 0\n`;
    const ms = `org 0x100\n${l}\n${pad.replace('times ' + gap + ' db 0x90', 'db ' + gap + ' dup (0x90)')}target: db 0\n`;
    writeFileSync(join(dir, 'j.asm'), ns);
    let nb;
    try { execFileSync('nasm', ['-f', 'bin', join(dir, 'j.asm'), '-o', join(dir, 'j.bin')], { stdio: 'pipe' }); nb = [...readFileSync(join(dir, 'j.bin'))]; } catch { continue; }
    const r = assemble(ms);
    const mb = [...r.bytes];
    jt++;
    if (r.errors.length || nb.length !== mb.length || nb.some((b, j) => b !== mb[j])) { jb++; console.log(`JUMP ${l} gap=${gap}\n   mine: ${r.errors.length ? r.errors[0].msg : hexs(mb)}\n   nasm: ${hexs(nb)}`); }
  }
  console.log(`jump tests: ${jt}, differ: ${jb}`);
}
