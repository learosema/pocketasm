// The instruction lines of the NASM differential tests (assembler vs nasm, disassembler vs ndisasm): ~19,800 variants
// of the instruction set (run in 16- and 32-bit code). `target` is a label (target equ 0x234).
import { SIMD } from '../js/simd.js';
const r8 = ['al','cl','dl','bl','ah','ch','dh','bh'];
const r16 = ['ax','cx','dx','bx','sp','bp','si','di'];
const r32 = ['eax','ecx','edx','ebx','esp','ebp','esi','edi'];
const sr = ['es','cs','ss','ds','fs','gs'];
const mems = ['[bx]','[bx+si]','[bx+di+5]','[bp]','[bp+si]','[bp+di-3]','[si]','[di+300]','[1234h]','[target]','[target+2]','[es:di]','[cs:bx+1]','[ds:bp]','[fs:si]',
  '[eax]','[ebx+ecx*4+10]','[esp]','[esp+8]','[ebp]','[ebp+4]','[eax*2+100]','[eax+eax*8]','[edi+200000]','[esi+ebp]','[1234567h]','[gs:ecx]'];
const imms = ['0','1','5','127','128','255','256','-1','-128','-129','1000','32767','65535','0x1234','target'];
export const lines = new Set();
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
  add(`jmp word ${m}`); add(`call word ${m}`); add(`jmp far dword ${m}`); add(`call far dword ${m}`); add(`jmp far ${m}`); add(`call far ${m}`);
}
// (NASM only) the size of a far pointer names its offset; a dword without far is a near jump
export const nasmFar = ['[bx]', '[target]', '[es:di+4]', '[eax*2+4]'].flatMap((m) => ['jmp', 'call'].flatMap((op) => ['far word', 'word far', 'far dword', 'dword far', 'far', 'dword', 'word'].map((s) => `${op} ${s} ${m}`)))
  .concat(['jmp', 'call'].flatMap((op) => ['dword 8:12345678h', 'dword 8:target', 'word 8:1234h', 'word 8:target', '8:target'].map((s) => `${op} ${s}`)));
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

// x87 FPU
const sts = ['st0','st1','st2','st3','st4','st5','st6','st7'];
for (const op of ['fadd','fmul','fsub','fsubr','fdiv','fdivr']) {
  for (const s of sts) { add(`${op} st0, ${s}`); add(`${op} ${s}, st0`); add(`${op} ${s}`); add(`${op} to ${s}`); }
  add(`${op}p`); for (const s of sts) { add(`${op}p ${s}`); add(`${op}p ${s}, st0`); }
}
for (const op of ['fcom','fcomp','fucom','fucomp','fxch']) { add(op); for (const s of sts) add(`${op} ${s}`); }
for (const op of ['fcomi','fcomip','fucomi','fucomip','fcmovb','fcmove','fcmovbe','fcmovu','fcmovnb','fcmovne','fcmovnbe','fcmovnu']) for (const s of sts) { add(`${op} ${s}`); add(`${op} st0, ${s}`); }
for (const s of sts) { add(`fld ${s}`); add(`fst ${s}`); add(`fstp ${s}`); add(`ffree ${s}`); }
for (const m of mems) {
  for (const op of ['fadd','fmul','fcom','fcomp','fsub','fsubr','fdiv','fdivr']) { add(`${op} dword ${m}`); add(`${op} qword ${m}`); }
  for (const op of ['fiadd','fimul','ficom','ficomp','fisub','fisubr','fidiv','fidivr']) { add(`${op} word ${m}`); add(`${op} dword ${m}`); }
  add(`fld dword ${m}`); add(`fld qword ${m}`); add(`fld tword ${m}`); add(`fst dword ${m}`); add(`fst qword ${m}`);
  add(`fstp dword ${m}`); add(`fstp qword ${m}`); add(`fstp tword ${m}`);
  add(`fild word ${m}`); add(`fild dword ${m}`); add(`fild qword ${m}`); add(`fist word ${m}`); add(`fist dword ${m}`);
  add(`fistp word ${m}`); add(`fistp dword ${m}`); add(`fistp qword ${m}`); add(`fbld tword ${m}`); add(`fbstp tword ${m}`);
  for (const op of ['fldcw','fnstcw','fstcw','fldenv','fnstenv','fstenv','frstor','fnsave','fsave','fnstsw','fstsw']) add(`${op} ${m}`);
}
for (const m of ['fnop','fchs','fabs','ftst','fxam','fld1','fldl2t','fldl2e','fldpi','fldlg2','fldln2','fldz','f2xm1','fyl2x','fptan','fpatan',
  'fxtract','fprem1','fdecstp','fincstp','fprem','fyl2xp1','fsqrt','fsincos','frndint','fscale','fsin','fcos','fcompp','fucompp','fninit','finit',
  'fnclex','fclex','fneni','feni','fndisi','fdisi','fsetpm'])
  add(m);
add('fnstsw ax'); add('fstsw ax');
add('dq 1.5, -0.1, 1e300'); add('dd 3.14159, -2.5e-3, 0.0'); add('dt 0.1, -1.0e4000, 1.0'); add('dq 1234567890123'); add('dd 1.0e-40');
// CPUID, XADD, CMPXCHG, CMPXCHG8B, MMX
add('cpuid'); add('emms');
for (const m of mems) {
  add(`xadd ${m}, al`); add(`xadd ${m}, bx`); add(`xadd ${m}, ecx`); add(`cmpxchg ${m}, dl`); add(`cmpxchg ${m}, si`); add(`cmpxchg ${m}, edi`); add(`cmpxchg8b ${m}`);
  add(`movd mm1, ${m}`); add(`movd ${m}, mm2`); add(`movq mm3, ${m}`); add(`movq ${m}, mm4`); add(`paddw mm5, ${m}`); add(`pmaddwd mm6, ${m}`);
}
for (const r of ['ax', 'bx', 'eax', 'esi']) { add(`xadd cx, ${r.length === 2 ? r : 'dx'}`); add(`cmpxchg ${r}, ${r.startsWith('e') ? 'edx' : 'dx'}`); }
add('xadd al, bl'); add('cmpxchg cl, dl');
for (const op of ['punpcklbw','punpcklwd','punpckldq','packsswb','pcmpgtb','pcmpgtw','pcmpgtd','packuswb','punpckhbw','punpckhwd','punpckhdq','packssdw',
  'pcmpeqb','pcmpeqw','pcmpeqd','psrlw','psrld','psrlq','pmullw','psubusb','psubusw','pand','paddusb','paddusw','pandn','psraw','psrad','pmulhw',
  'psubsb','psubsw','por','paddsb','paddsw','pxor','psllw','pslld','psllq','pmaddwd','psubb','psubw','psubd','paddb','paddw','paddd'])
  for (const [a, b] of [['mm0', 'mm1'], ['mm7', 'mm2'], ['mm3', 'mm3']]) add(`${op} ${a}, ${b}`);
for (const op of ['psrlw','psrld','psrlq','psraw','psrad','psllw','pslld','psllq']) for (const i of ['0', '1', '15', '31', '63']) add(`${op} mm2, ${i}`);
for (const r of ['eax', 'ebx', 'edi']) { add(`movd mm0, ${r}`); add(`movd ${r}, mm7`); }
add('movq mm0, mm1'); add('movq mm6, mm2');
// system instructions (protected mode)
for (const m of ['[bx]', '[si+4]', '[1234h]', '[eax]', '[es:di]']) for (const op of ['lgdt', 'lidt', 'sgdt', 'sidt', 'invlpg', 'smsw', 'lmsw', 'sldt', 'str', 'lldt', 'ltr', 'verr', 'verw']) add(`${op} ${m}`);
for (const r of ['ax', 'bx', 'di']) for (const op of ['smsw', 'lmsw', 'sldt', 'str', 'lldt', 'ltr', 'verr', 'verw']) add(`${op} ${r}`);
// lar, lsl, arpl (round 7)
for (const m of ['[bx]', '[si+4]', '[1234h]', '[eax]', 'cx']) { add(`lar ax, ${m}`); add(`lar edx, ${m}`); add(`lsl bx, ${m}`); add(`lsl ecx, ${m}`); add(`arpl ${m}, dx`); }
add('smsw eax'); add('clts'); add('invd'); add('wbinvd');
for (const c of ['cr0', 'cr2', 'cr3', 'cr4', 'dr0', 'dr3', 'dr6', 'dr7']) for (const r of ['eax', 'ebx', 'edi']) { add(`mov ${r}, ${c}`); add(`mov ${c}, ${r}`); }
add('jmp dword 8:12345678h'); add('jmp word 8:1234h'); add('call dword 10h:1000h');
// MMX, SSE, SSE2 (round 7): every form of every entry of the table in js/simd.js
{
  const simdMems = ['[bx]', '[bp+si+5]', '[di+300]', '[1234h]', '[es:di]', '[eax]', '[ebx+ecx*4+10]', '[esp+8]', '[gs:ecx]'];
  const SZ = { 2: 'word ', 4: 'dword ', 8: 'qword ', 16: 'oword ' };
  const pick = (l, e, k) => {
    switch (l) {
      case 'V': return ['xmm1', 'xmm6'];
      case 'U': return ['xmm2', 'xmm7'];
      case 'P': return ['mm1', 'mm6'];
      case 'N': return ['mm2', 'mm7'];
      case 'G': return ['eax', 'edi'];
      case 'I': return e.op === 0xc2 ? ['0', '5', '7', '8'] : ['0', '3', '1bh', '255'];
      case 'W': return ['xmm3', ...simdMems];
      case 'Q': return ['mm3', ...simdMems];
      case 'E': return [e.msz === 2 ? 'dx' : 'ecx', 'esi', ...simdMems];
      case 'M': return simdMems;
    }
    return [];
  };
  for (const e of SIMD) {
    if (e.f === 'Z') { add(e.mn); continue; }
    const ls = e.f.split(',');
    const lists = ls.map((l, k) => pick(l, e, k));
    // each choice of the r/m operand with the first of the others, and the second of each other operand once
    const rmAt = ls.findIndex((l) => 'WQEMUN'.includes(l));
    for (const x of lists[rmAt]) add(`${e.mn} ${ls.map((l, k) => (k === rmAt ? x : lists[k][0])).join(', ')}`);
    for (let k = 0; k < ls.length; k++) for (const y of lists[k].slice(1, k === rmAt ? 2 : 4)) add(`${e.mn} ${ls.map((l, j) => (j === k ? y : j === rmAt ? lists[j][0] : lists[j][0])).join(', ')}`);
    // an explicit size on the memory operand
    if (e.msz && rmAt >= 0 && ls[rmAt] !== 'U' && ls[rmAt] !== 'N') add(`${e.mn} ${ls.map((l, k) => (k === rmAt ? SZ[e.msz] + '[bx+di]' : lists[k][0])).join(', ')}`);
  }
}
add('movsd'); add('cmpsd'); add('rep movsd'); add('pause');
// 64-bit expressions (round 7): exact beyond 2^53, bitwise beyond 32 bits, wrapping at 64 bits like nasm
for (const e of ['1 << 60', '(1 << 63) - 1', '1 << 63', '(1 << 63) >> 4', '0xffffffff * 0xffffffff', '0x123456789abcdef0 ^ 0xff', '0xffffffffffffffff',
  '0x100000000 | 1', '~0', '0x8000000000000000 + 0x8000000000000000', '12345678901234567890', '-9223372036854775808', '0xfedcba9876543210 & 0x0000ffff0000ffff',
  '(0x123456789 << 20) + 0xabc', '0x7fffffffffffffff * 2'])
  add(`dq ${e}`);
add('mov eax, (0x100000000 | 5) & 0xffffffff'); add('mov eax, 0x123456789 >> 4'); add('mov ebx, 0x1234567890 >> 16 & 0xffff');
