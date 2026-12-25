#!/usr/bin/env node
// gen-instructions.mjs - writes docs/instructions.md from the assembler's mnemonic table (js/asm.js), so the list of
// supported instructions can't get out of date:  npm run docs:instructions
// test/docs.test.mjs checks that the committed file is up to date.

import { writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MNEMONICS } from '../js/asm.js';
import { CMP_PREDICATES } from '../js/simd.js';

// [group, [[names..., description], ...]]; names not listed here end up under "Other"
const GROUPS = [
  ['Moving data', [
    [['mov'], 'copy a register, memory, immediate or segment register'],
    [['movzx', 'movsx'], 'copy with zero / sign extension (386)'],
    [['xchg'], 'exchange two operands'],
    [['push', 'pop'], 'stack (also segment registers, immediates, memory)'],
    [['pusha', 'popa', 'pushad', 'popad'], 'all general registers (16 / 32 bit)'],
    [['lea'], 'load the effective address'],
    [['lds', 'les', 'lss', 'lfs', 'lgs'], 'load a far pointer into a segment register and a register'],
    [['xlat', 'xlatb'], 'al = [ds:bx + al]'],
    [['cbw', 'cwd', 'cwde', 'cdq'], 'sign-extend al / ax / eax'],
    [['bswap'], 'reverse the bytes of a 32-bit register (486)'],
    [['in', 'out'], 'I/O ports (immediate port or dx)'],
  ]],
  ['Arithmetic', [
    [['add', 'adc', 'sub', 'sbb', 'cmp'], 'add / subtract (with carry), compare'],
    [['inc', 'dec', 'neg'], 'increment, decrement, negate'],
    [['mul', 'imul'], 'unsigned / signed multiply (imul also with 2 and 3 operands)'],
    [['div', 'idiv'], 'unsigned / signed divide (divide error: INT 0)'],
  ]],
  ['Logic and bits', [
    [['and', 'or', 'xor', 'not', 'test'], 'bitwise operations, test = and without storing'],
    [['shl', 'sal', 'shr', 'sar'], 'shifts by 1, cl or an immediate'],
    [['rol', 'ror', 'rcl', 'rcr'], 'rotations (rcl/rcr through the carry)'],
    [['shld', 'shrd'], 'double-precision shifts (386)'],
    [['bt', 'bts', 'btr', 'btc'], 'test (and set / reset / complement) a bit (386)'],
    [['bsf', 'bsr'], 'scan for the lowest / highest set bit (386)'],
  ]],
  ['Jumps, calls, loops', [
    [['jmp'], 'jump: short, near, far, indirect'],
    [['call', 'ret', 'retn', 'retf'], 'subroutines (near and far, ret n removes arguments)'],
    [['jcc'], 'conditional jump (short and near): see the condition codes below'],
    [['loop', 'loope', 'loopz', 'loopne', 'loopnz'], 'decrement cx, jump while not zero (and ZF set / clear)'],
    [['jcxz', 'jecxz'], 'jump if cx / ecx is zero'],
    [['enter', 'leave'], 'stack frames'],
    [['int', 'int3', 'into', 'iret', 'iretw', 'iretd'], 'software interrupts and return from interrupt'],
  ]],
  ['Strings', [
    [['movsb', 'movsw', 'movsd', 'movs'], 'copy [ds:si] to [es:di]'],
    [['cmpsb', 'cmpsw', 'cmpsd', 'cmps'], 'compare [ds:si] with [es:di]'],
    [['stosb', 'stosw', 'stosd', 'stos'], 'store al / ax / eax at [es:di]'],
    [['lodsb', 'lodsw', 'lodsd', 'lods'], 'load from [ds:si]'],
    [['scasb', 'scasw', 'scasd', 'scas'], 'compare al / ax / eax with [es:di]'],
    [['insb', 'insw', 'insd', 'ins', 'outsb', 'outsw', 'outsd', 'outs'], 'string I/O through port dx'],
    [['rep', 'repe', 'repz', 'repne', 'repnz'], 'repeat cx times (and while equal / not equal)'],
  ]],
  ['Flags and conditions', [
    [['clc', 'stc', 'cmc'], 'clear / set / complement the carry flag'],
    [['cli', 'sti'], 'disable / enable interrupts'],
    [['cld', 'std'], 'string direction: up / down'],
    [['pushf', 'popf', 'pushfd', 'popfd'], 'flags on the stack'],
    [['lahf', 'sahf'], 'flags to / from ah'],
    [['setcc'], 'set a byte to 0 or 1 by a condition (386)'],
    [['cmovcc'], 'conditional move (Pentium Pro)'],
    [['salc'], 'al = 0 or FFh by the carry (undocumented)'],
  ]],
  ['BCD', [
    [['daa', 'das', 'aaa', 'aas', 'aam', 'aad'], 'decimal adjust after add / subtract / multiply / before divide'],
  ]],
  ['FPU (x87)', [
    [['fld', 'fst', 'fstp'], 'load / store a real (dword, qword, tword) or st(i); fstp pops'],
    [['fild', 'fist', 'fistp'], 'load / store an integer (word, dword, qword), rounded by the control word'],
    [['fbld', 'fbstp'], 'load / store 18 packed BCD digits (tword)'],
    [['fxch'], 'exchange st0 and st(i)'],
    [['fadd', 'fsub', 'fsubr', 'fmul', 'fdiv', 'fdivr'], 'arithmetic: st0 with a real or st(i), or st(i) with st0 (`fsubr`/`fdivr`: reversed)'],
    [['faddp', 'fsubp', 'fsubrp', 'fmulp', 'fdivp', 'fdivrp'], 'st(i) op st0, then pop'],
    [['fiadd', 'fisub', 'fisubr', 'fimul', 'fidiv', 'fidivr'], 'arithmetic with an integer (word, dword)'],
    [['fcom', 'fcomp', 'fcompp', 'fucom', 'fucomp', 'fucompp', 'ficom', 'ficomp', 'ftst'], 'compare: C3, C2, C0 in the status word'],
    [['fcomi', 'fcomip', 'fucomi', 'fucomip'], 'compare into ZF, PF, CF (Pentium Pro)'],
    [['fcmovb', 'fcmove', 'fcmovbe', 'fcmovu', 'fcmovnb', 'fcmovne', 'fcmovnbe', 'fcmovnu'], 'st0 = st(i) by a flag condition (Pentium Pro)'],
    [['fchs', 'fabs', 'fsqrt', 'frndint', 'fscale', 'fxtract', 'fprem', 'fprem1'], 'sign, absolute value, square root, round, scale by 2^st1, split, remainder'],
    [['fsin', 'fcos', 'fsincos', 'fptan', 'fpatan', 'f2xm1', 'fyl2x', 'fyl2xp1'], 'transcendental functions'],
    [['fld1', 'fldz', 'fldpi', 'fldl2e', 'fldl2t', 'fldlg2', 'fldln2'], 'constants: 1, 0, π, log₂e, log₂10, log₁₀2, ln 2'],
    [['fxam'], 'classify st0 (C3, C2, C1, C0)'],
    [['finit', 'fninit', 'fclex', 'fnclex'], 'reset the FPU / clear its exception flags'],
    [['fldcw', 'fstcw', 'fnstcw', 'fstsw', 'fnstsw'], 'control word, status word (`fstsw ax`)'],
    [['fldenv', 'fstenv', 'fnstenv', 'fsave', 'fnsave', 'frstor'], 'the FPU environment (14 bytes) / its whole state (94 bytes)'],
    [['ffree', 'ffreep', 'fincstp', 'fdecstp', 'fnop'], 'free a register, rotate the stack, no operation'],
    [['feni', 'fneni', 'fdisi', 'fndisi', 'fsetpm'], '8087/287 instructions (do nothing on a 387)'],
  ]],
  ['MMX', [
    [['movd', 'movq'], 'move 32 / 64 bits between MMX registers (mm0…mm7), xmm registers, memory and 32-bit registers'],
    [['paddb', 'paddw', 'paddd', 'psubb', 'psubw', 'psubd'], 'add / subtract packed bytes, words, doublewords (wrapping); every packed integer instruction also works on xmm registers (SSE2)'],
    [['paddsb', 'paddsw', 'psubsb', 'psubsw', 'paddusb', 'paddusw', 'psubusb', 'psubusw'], 'the same with signed / unsigned saturation'],
    [['pmullw', 'pmulhw', 'pmaddwd'], 'multiply words: low / high halves, multiply and add pairs'],
    [['pcmpeqb', 'pcmpeqw', 'pcmpeqd', 'pcmpgtb', 'pcmpgtw', 'pcmpgtd'], 'compare: all ones where equal / greater (signed)'],
    [['pand', 'pandn', 'por', 'pxor'], 'bitwise logic on 64 bits (pandn: not first, then and)'],
    [['psllw', 'pslld', 'psllq', 'psrlw', 'psrld', 'psrlq', 'psraw', 'psrad'], 'shift lanes left / right / arithmetic right (by an immediate or a register)'],
    [['packsswb', 'packssdw', 'packuswb'], 'narrow two registers\' lanes into one, with saturation'],
    [['punpcklbw', 'punpcklwd', 'punpckldq', 'punpckhbw', 'punpckhwd', 'punpckhdq'], 'interleave the low / high halves of two registers'],
    [['emms'], 'end MMX code: free the FPU registers (before FPU code)'],
    [['pavgb', 'pavgw', 'pminub', 'pmaxub', 'pminsw', 'pmaxsw', 'pmulhuw', 'psadbw'], 'average, minimum / maximum, unsigned multiply high, sum of absolute differences (SSE)'],
    [['pshufw', 'pinsrw', 'pextrw', 'pmovmskb'], 'shuffle words by an immediate, insert / extract a word, the bytes\' sign bits into a register (SSE)'],
    [['movntq', 'maskmovq'], 'store (bytes selected by a mask) bypassing the cache (SSE)'],
    [['paddq', 'psubq', 'pmuludq'], 'add / subtract quadwords, multiply unsigned doublewords to a quadword (SSE2)'],
  ]],
  ['SSE (single precision)', [
    [['movaps', 'movups', 'movss'], 'move 128 bits (`movaps`: memory aligned to 16 bytes) or one float between xmm0…xmm7 and memory'],
    [['movlps', 'movhps', 'movhlps', 'movlhps'], 'move the low / high 64 bits'],
    [['addps', 'subps', 'mulps', 'divps', 'addss', 'subss', 'mulss', 'divss'], 'arithmetic on four floats (ps) or the lowest one (ss)'],
    [['sqrtps', 'sqrtss', 'rcpps', 'rcpss', 'rsqrtps', 'rsqrtss'], 'square root, reciprocal, reciprocal square root (`rcp`/`rsqrt`: exact here; a real CPU gives 12 bits)'],
    [['minps', 'maxps', 'minss', 'maxss'], 'minimum / maximum (a NaN or two zeros: the second operand)'],
    [['andps', 'andnps', 'orps', 'xorps'], 'bitwise logic on 128 bits'],
    [['cmpps', 'cmpss'], 'compare with a predicate 0-7 (eq, lt, le, unord, neq, nlt, nle, ord): all ones where true; also as `cmpeqps`, `cmpltss` …'],
    [['comiss', 'ucomiss'], 'compare the lowest floats into ZF, PF, CF (`comiss` signals on a quiet NaN too)'],
    [['shufps', 'unpcklps', 'unpckhps'], 'pick lanes by an immediate, interleave the low / high halves'],
    [['movmskps'], 'the four sign bits into a 32-bit register'],
    [['cvtsi2ss', 'cvtss2si', 'cvttss2si', 'cvtpi2ps', 'cvtps2pi', 'cvttps2pi'], 'convert between floats and integers (32-bit register, MMX register); `cvtt`: truncate'],
    [['ldmxcsr', 'stmxcsr'], 'load / store MXCSR: exception flags and masks, rounding, DAZ, FTZ'],
    [['fxsave', 'fxrstor'], 'the FPU, MMX and SSE state (512 bytes aligned to 16)'],
    [['movntps', 'prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2', 'sfence'], 'cache hints and ordering (store, do nothing here)'],
  ]],
  ['SSE2 (double precision, integers in xmm)', [
    [['movapd', 'movupd', 'movsd', 'movlpd', 'movhpd'], 'move two doubles / one double (`movsd` with operands; without: the string instruction)'],
    [['addpd', 'subpd', 'mulpd', 'divpd', 'sqrtpd', 'minpd', 'maxpd', 'addsd', 'subsd', 'mulsd', 'divsd', 'sqrtsd', 'minsd', 'maxsd'], 'arithmetic on two doubles (pd) or the lowest one (sd)'],
    [['andpd', 'andnpd', 'orpd', 'xorpd', 'shufpd', 'unpcklpd', 'unpckhpd', 'movmskpd'], 'logic, lanes and sign bits as for single precision'],
    [['cmppd', 'cmpsd', 'comisd', 'ucomisd'], 'compares as for single precision (also `cmpeqpd`, `cmpltsd` …)'],
    [['ps', 'pd', 'ss', 'sd'].flatMap((k) => CMP_PREDICATES.map((c) => 'cmp' + c + k)), 'the compares with the predicate in the name (NASM\'s and FASM\'s names): `cmpltps xmm0, xmm1` = `cmpps xmm0, xmm1, 1`'],
    [['cvtsi2sd', 'cvtsd2si', 'cvttsd2si', 'cvtpi2pd', 'cvtpd2pi', 'cvttpd2pi', 'cvtdq2pd', 'cvtpd2dq', 'cvttpd2dq', 'cvtdq2ps', 'cvtps2dq', 'cvttps2dq'], 'convert between doubles / floats and integers'],
    [['cvtps2pd', 'cvtpd2ps', 'cvtss2sd', 'cvtsd2ss'], 'convert between floats and doubles'],
    [['movdqa', 'movdqu', 'movq2dq', 'movdq2q'], 'move 128 bits of integers; between xmm and MMX registers'],
    [['pshufd', 'pshufhw', 'pshuflw', 'punpcklqdq', 'punpckhqdq', 'pslldq', 'psrldq'], 'shuffle doublewords / the high or low words, interleave quadwords, shift the whole register by bytes'],
    [['movntdq', 'movntpd', 'movnti', 'maskmovdqu', 'clflush', 'lfence', 'mfence'], 'stores bypassing the cache, cache flush, ordering (do nothing special here)'],
  ]],
  ['System (protected mode)', [
    [['lgdt', 'lidt', 'sgdt', 'sidt'], 'load / store the GDT and IDT registers (limit word, base dword)'],
    [['lmsw', 'smsw'], 'load / store the low word of CR0 (the machine status word)'],
    [['clts', 'invd', 'wbinvd', 'invlpg'], 'clear CR0.TS; caches and TLB (do nothing here)'],
    [['lldt', 'sldt'], 'load / store the LDT register (protected mode; lldt in ring 0)'],
    [['ltr', 'str'], 'load / store the task register: the TSS with the inner rings\' stacks and the I/O bitmap (protected mode; ltr in ring 0)'],
    [['verr', 'verw'], 'ZF = 1 if the segment can be read / written at the current privilege level'],
    [['lar', 'lsl'], 'a descriptor\'s access rights / limit, if visible at the current privilege level (ZF = 1)'],
    [['arpl'], 'raise a selector\'s RPL to another one\'s (ZF = 1 if it changed)'],
  ]],
  ['Other', [
    [['nop'], 'no operation'],
    [['pause'], 'a hint in spin loops (does nothing)'],
    [['hlt'], 'halt until the next interrupt'],
    [['wait', 'fwait'], 'wait for the FPU (does nothing: it is always done)'],
    [['lock'], 'lock prefix (accepted, no effect)'],
    [['rdtsc'], 'edx:eax = instruction counter (Pentium)'],
    [['cpuid'], 'CPU identification: vendor "PocketASMx86", a Pentium M (family 6) with FPU, TSC, CX8, CMOV, CLFSH, MMX, FXSR, SSE, SSE2'],
    [['xadd', 'cmpxchg'], 'exchange and add / compare with the accumulator and exchange (486)'],
    [['cmpxchg8b'], 'compare edx:eax with a qword and exchange with ecx:ebx (Pentium)'],
    [['ud2'], 'invalid opcode (the CPU stops with an error)'],
  ]],
];

const CC = ['o', 'no', 'b', 'c', 'nae', 'ae', 'nb', 'nc', 'e', 'z', 'ne', 'nz', 'be', 'na', 'a', 'nbe', 's', 'ns', 'p', 'pe', 'np', 'po', 'l', 'nge', 'ge', 'nl', 'le', 'ng', 'g', 'nle'];
const all = [...MNEMONICS].sort();
const covered = new Set();
for (const [, rows] of GROUPS) for (const [names] of rows) for (const n of names) {
  if (n === 'jcc' || n === 'setcc' || n === 'cmovcc') { for (const c of CC) covered.add((n === 'jcc' ? 'j' : n === 'setcc' ? 'set' : 'cmov') + c); continue; }
  covered.add(n);
}
const unlisted = all.filter((n) => !covered.has(n));
if (unlisted.length) GROUPS.push(['Not described yet', [[unlisted, '']]]);
const ccPresent = CC.filter((c) => MNEMONICS.has('j' + c));

let md = `# Instructions

<!-- GENERATED by tools/gen-instructions.mjs from js/asm.js: run \`npm run docs:instructions\` after changing the assembler. -->

The assembler and the CPU support the 8086/80186 instruction set, the 386 registers and these additions:
${[...MNEMONICS].length} mnemonics in all. Operand sizes: 8 and 16 bit, 32 bit with the \`eax\`… registers (the assembler adds the
\`66h\`/\`67h\` prefixes), the x87 FPU (387, with the Pentium Pro's \`fcomi\`/\`fcmov\`), MMX, SSE and SSE2 (\`xmm0\`…\`xmm7\`; 16-byte memory operands are \`oword\`, or \`dqword\` like FASM). \`mov\` also moves to and from \`cr0\` \`cr2\` \`cr3\` \`cr4\` and \`dr0\`…\`dr7\`. Protected mode: see [the machine](machine.md#protected-mode).

`;
for (const [group, rows] of GROUPS) {
  md += `## ${group}\n\n| Instruction | What it does |\n|---|---|\n`;
  for (const [names, text] of rows) {
    const present = names.filter((n) => n === 'jcc' || n === 'setcc' || n === 'cmovcc' || MNEMONICS.has(n));
    if (present.length) md += `| ${present.map((n) => '`' + n + '`').join(' ')} | ${text} |\n`;
  }
  md += '\n';
}
md += `## Condition codes

\`jcc\`, \`setcc\` and \`cmovcc\` exist for these conditions (synonyms share a column):

| Condition | Meaning | Flags |
|---|---|---|
| \`o\` / \`no\` | overflow / no overflow | OF = 1 / 0 |
| \`b\` \`c\` \`nae\` / \`ae\` \`nb\` \`nc\` | below / above or equal (unsigned) | CF = 1 / 0 |
| \`e\` \`z\` / \`ne\` \`nz\` | equal (zero) / not equal | ZF = 1 / 0 |
| \`be\` \`na\` / \`a\` \`nbe\` | below or equal / above (unsigned) | CF or ZF / neither |
| \`s\` / \`ns\` | sign / no sign | SF = 1 / 0 |
| \`p\` \`pe\` / \`np\` \`po\` | parity even / odd | PF = 1 / 0 |
| \`l\` \`nge\` / \`ge\` \`nl\` | less / greater or equal (signed) | SF ≠ OF / SF = OF |
| \`le\` \`ng\` / \`g\` \`nle\` | less or equal / greater (signed) | ZF or SF ≠ OF / neither |

All ${ccPresent.length} condition names: ${ccPresent.map((c) => '`' + c + '`').join(' ')}.
`;

export const instructionsMarkdown = md;
export const instructionsPath = fileURLToPath(new URL('../docs/instructions.md', import.meta.url));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeFileSync(instructionsPath, md);
