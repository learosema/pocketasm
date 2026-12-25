// simd.js - the MMX, SSE and SSE2 instructions as one table, shared by the assembler (asm.js) and the disassembler
// (disasm.js), so both always agree on the encodings.
//
// An entry: { mn, p, op, f, msz, ext, imm }
//   p    the mandatory prefix (0, 0x66, 0xf2, 0xf3), written right before 0F (after segment and 67h prefixes, like
//        nasm and fasm do)
//   op   the byte after 0F
//   f    the operands, in assembly order:
//          V xmm (ModRM reg)      W xmm or memory (r/m)   U xmm (r/m, register only)
//          P mm (ModRM reg)       Q mm or memory (r/m)    N mm (r/m, register only)
//          G r32 (ModRM reg)      E r32 or memory (r/m; r16 too when msz is 2)
//          M memory only (r/m)    I imm8                  Z no operands
//   msz  the size of a memory operand in bytes (0: any)
//   ext  the ModRM reg field when the opcode is a group (0F 71-73, 0F AE, 0F 18); for Z the whole ModRM byte (sfence)
//   imm  a fixed immediate (cmpeqps = cmpps with 0)

export const SIMD = [];
const add = (mn, p, op, f, msz = 0, ext, imm) => SIMD.push({ mn, p, op, f, msz, ...(ext !== undefined ? { ext } : {}), ...(imm !== undefined ? { imm } : {}) });

// packed integers: MMX (mm, mm/m64) and, with 66h, the same on xmm (SSE2)
const INT = {
  punpcklbw: 0x60, punpcklwd: 0x61, punpckldq: 0x62, packsswb: 0x63, pcmpgtb: 0x64, pcmpgtw: 0x65, pcmpgtd: 0x66, packuswb: 0x67,
  punpckhbw: 0x68, punpckhwd: 0x69, punpckhdq: 0x6a, packssdw: 0x6b, pcmpeqb: 0x74, pcmpeqw: 0x75, pcmpeqd: 0x76,
  psrlw: 0xd1, psrld: 0xd2, psrlq: 0xd3, paddq: 0xd4, pmullw: 0xd5, psubusb: 0xd8, psubusw: 0xd9, pminub: 0xda, pand: 0xdb,
  paddusb: 0xdc, paddusw: 0xdd, pmaxub: 0xde, pandn: 0xdf, pavgb: 0xe0, psraw: 0xe1, psrad: 0xe2, pavgw: 0xe3, pmulhuw: 0xe4,
  pmulhw: 0xe5, psubsb: 0xe8, psubsw: 0xe9, pminsw: 0xea, por: 0xeb, paddsb: 0xec, paddsw: 0xed, pmaxsw: 0xee, pxor: 0xef,
  psllw: 0xf1, pslld: 0xf2, psllq: 0xf3, pmuludq: 0xf4, pmaddwd: 0xf5, psadbw: 0xf6, psubb: 0xf8, psubw: 0xf9, psubd: 0xfa,
  psubq: 0xfb, paddb: 0xfc, paddw: 0xfd, paddd: 0xfe,
};
for (const [mn, op] of Object.entries(INT)) { add(mn, 0, op, 'P,Q', 8); add(mn, 0x66, op, 'V,W', 16); }
add('punpcklqdq', 0x66, 0x6c, 'V,W', 16); add('punpckhqdq', 0x66, 0x6d, 'V,W', 16);
// shifts by an immediate: 0F 71/72/73 /n ib
for (const [mn, op, ext] of [['psrlw', 0x71, 2], ['psraw', 0x71, 4], ['psllw', 0x71, 6], ['psrld', 0x72, 2], ['psrad', 0x72, 4], ['pslld', 0x72, 6], ['psrlq', 0x73, 2], ['psllq', 0x73, 6]]) {
  add(mn, 0, op, 'N,I', 0, ext); add(mn, 0x66, op, 'U,I', 0, ext);
}
add('psrldq', 0x66, 0x73, 'U,I', 0, 3); add('pslldq', 0x66, 0x73, 'U,I', 0, 7);
add('movd', 0, 0x6e, 'P,E', 4); add('movd', 0, 0x7e, 'E,P', 4); add('movd', 0x66, 0x6e, 'V,E', 4); add('movd', 0x66, 0x7e, 'E,V', 4);
add('movq', 0, 0x6f, 'P,Q', 8); add('movq', 0, 0x7f, 'Q,P', 8); add('movq', 0xf3, 0x7e, 'V,W', 8); add('movq', 0x66, 0xd6, 'W,V', 8);
add('emms', 0, 0x77, 'Z');
add('pshufw', 0, 0x70, 'P,Q,I', 8); add('pshufd', 0x66, 0x70, 'V,W,I', 16); add('pshufhw', 0xf3, 0x70, 'V,W,I', 16); add('pshuflw', 0xf2, 0x70, 'V,W,I', 16);
add('pinsrw', 0, 0xc4, 'P,E,I', 2); add('pinsrw', 0x66, 0xc4, 'V,E,I', 2);
add('pextrw', 0, 0xc5, 'G,N,I'); add('pextrw', 0x66, 0xc5, 'G,U,I');
add('pmovmskb', 0, 0xd7, 'G,N'); add('pmovmskb', 0x66, 0xd7, 'G,U');
add('movntq', 0, 0xe7, 'M,P', 8); add('movntdq', 0x66, 0xe7, 'M,V', 16);
add('maskmovq', 0, 0xf7, 'P,N'); add('maskmovdqu', 0x66, 0xf7, 'V,U');
add('movq2dq', 0xf3, 0xd6, 'V,N'); add('movdq2q', 0xf2, 0xd6, 'P,U');
add('movdqa', 0x66, 0x6f, 'V,W', 16); add('movdqa', 0x66, 0x7f, 'W,V', 16);
add('movdqu', 0xf3, 0x6f, 'V,W', 16); add('movdqu', 0xf3, 0x7f, 'W,V', 16);

// floating point: packed single (no prefix), packed double (66h), scalar single (F3h), scalar double (F2h)
const KINDS = [['ps', 0, 16], ['pd', 0x66, 16], ['ss', 0xf3, 4], ['sd', 0xf2, 8]];
for (const [name, op] of [['sqrt', 0x51], ['add', 0x58], ['mul', 0x59], ['sub', 0x5c], ['min', 0x5d], ['div', 0x5e], ['max', 0x5f]])
  for (const [k, p, msz] of KINDS) add(name + k, p, op, 'V,W', msz);
for (const [name, op] of [['rsqrt', 0x52], ['rcp', 0x53]]) { add(name + 'ps', 0, op, 'V,W', 16); add(name + 'ss', 0xf3, op, 'V,W', 4); }
for (const [name, op] of [['and', 0x54], ['andn', 0x55], ['or', 0x56], ['xor', 0x57], ['unpckl', 0x14], ['unpckh', 0x15]]) { add(name + 'ps', 0, op, 'V,W', 16); add(name + 'pd', 0x66, op, 'V,W', 16); }
for (const [k, p, msz] of KINDS) { const mn = (k[0] === 'p' ? 'movu' : 'mov') + k; add(mn, p, 0x10, 'V,W', msz); add(mn, p, 0x11, 'W,V', msz); }
add('movaps', 0, 0x28, 'V,W', 16); add('movaps', 0, 0x29, 'W,V', 16); add('movapd', 0x66, 0x28, 'V,W', 16); add('movapd', 0x66, 0x29, 'W,V', 16);
add('movlps', 0, 0x12, 'V,M', 8); add('movlps', 0, 0x13, 'M,V', 8); add('movhlps', 0, 0x12, 'V,U');
add('movhps', 0, 0x16, 'V,M', 8); add('movhps', 0, 0x17, 'M,V', 8); add('movlhps', 0, 0x16, 'V,U');
add('movlpd', 0x66, 0x12, 'V,M', 8); add('movlpd', 0x66, 0x13, 'M,V', 8); add('movhpd', 0x66, 0x16, 'V,M', 8); add('movhpd', 0x66, 0x17, 'M,V', 8);
add('movntps', 0, 0x2b, 'M,V', 16); add('movntpd', 0x66, 0x2b, 'M,V', 16);
add('movmskps', 0, 0x50, 'G,U'); add('movmskpd', 0x66, 0x50, 'G,U');
add('ucomiss', 0, 0x2e, 'V,W', 4); add('ucomisd', 0x66, 0x2e, 'V,W', 8); add('comiss', 0, 0x2f, 'V,W', 4); add('comisd', 0x66, 0x2f, 'V,W', 8);
add('shufps', 0, 0xc6, 'V,W,I', 16); add('shufpd', 0x66, 0xc6, 'V,W,I', 16);
// compares: cmpps xmm, xmm/m, predicate, and nasm's names with the predicate in them (cmpltps = cmpps with 1)
export const CMP_PREDICATES = ['eq', 'lt', 'le', 'unord', 'neq', 'nlt', 'nle', 'ord'];
for (const [k, p, msz] of KINDS) {
  add('cmp' + k, p, 0xc2, 'V,W,I', msz);
  CMP_PREDICATES.forEach((c, n) => add('cmp' + c + k, p, 0xc2, 'V,W', msz, undefined, n));
}
// conversions
add('cvtpi2ps', 0, 0x2a, 'V,Q', 8); add('cvtpi2pd', 0x66, 0x2a, 'V,Q', 8); add('cvtsi2ss', 0xf3, 0x2a, 'V,E', 4); add('cvtsi2sd', 0xf2, 0x2a, 'V,E', 4);
add('cvttps2pi', 0, 0x2c, 'P,W', 8); add('cvttpd2pi', 0x66, 0x2c, 'P,W', 16); add('cvttss2si', 0xf3, 0x2c, 'G,W', 4); add('cvttsd2si', 0xf2, 0x2c, 'G,W', 8);
add('cvtps2pi', 0, 0x2d, 'P,W', 8); add('cvtpd2pi', 0x66, 0x2d, 'P,W', 16); add('cvtss2si', 0xf3, 0x2d, 'G,W', 4); add('cvtsd2si', 0xf2, 0x2d, 'G,W', 8);
add('cvtps2pd', 0, 0x5a, 'V,W', 8); add('cvtpd2ps', 0x66, 0x5a, 'V,W', 16); add('cvtss2sd', 0xf3, 0x5a, 'V,W', 4); add('cvtsd2ss', 0xf2, 0x5a, 'V,W', 8);
add('cvtdq2ps', 0, 0x5b, 'V,W', 16); add('cvtps2dq', 0x66, 0x5b, 'V,W', 16); add('cvttps2dq', 0xf3, 0x5b, 'V,W', 16);
add('cvttpd2dq', 0x66, 0xe6, 'V,W', 16); add('cvtdq2pd', 0xf3, 0xe6, 'V,W', 8); add('cvtpd2dq', 0xf2, 0xe6, 'V,W', 16);
// state, cache and ordering
add('fxsave', 0, 0xae, 'M', 0, 0); add('fxrstor', 0, 0xae, 'M', 0, 1); add('ldmxcsr', 0, 0xae, 'M', 4, 2); add('stmxcsr', 0, 0xae, 'M', 4, 3);
add('clflush', 0, 0xae, 'M', 0, 7);
add('lfence', 0, 0xae, 'Z', 0, 0xe8); add('mfence', 0, 0xae, 'Z', 0, 0xf0); add('sfence', 0, 0xae, 'Z', 0, 0xf8);
['prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2'].forEach((mn, n) => add(mn, 0, 0x18, 'M', 0, n));
add('movnti', 0, 0xc3, 'M,G', 4);

/** The entries of each mnemonic, in table order (the assembler takes the first whose operands fit). */
export const SIMD_BY_MN = new Map();
for (const e of SIMD) { if (!SIMD_BY_MN.has(e.mn)) SIMD_BY_MN.set(e.mn, []); SIMD_BY_MN.get(e.mn).push(e); }

/** The entries by prefix and opcode (`p * 256 + op`), for the disassembler. */
export const SIMD_BY_OP = new Map();
for (const e of SIMD) {
  if (e.imm !== undefined) continue; // (cmpeqps …: the disassembler picks the name from the immediate)
  const k = e.p * 256 + e.op;
  if (!SIMD_BY_OP.has(k)) SIMD_BY_OP.set(k, []);
  SIMD_BY_OP.get(k).push(e);
}

const RM_REG = new Set(['W', 'U', 'Q', 'N', 'E']), RM_MEM = new Set(['W', 'Q', 'E', 'M']);
/** The r/m operand's letter of a form (null: none). */
export const rmLetter = (f) => f.split(',').find((l) => RM_MEM.has(l) || l === 'U' || l === 'N') ?? null;
/** Does entry `e` take a ModRM with this mod and reg field? */
export function fitsModrm(e, modrm) {
  const mod = modrm >> 6, reg = (modrm >> 3) & 7;
  if (e.f === 'Z') return e.ext === undefined || e.ext === modrm;
  if (e.ext !== undefined && e.ext !== reg) return false;
  const l = rmLetter(e.f);
  return mod === 3 ? RM_REG.has(l) : RM_MEM.has(l);
}
