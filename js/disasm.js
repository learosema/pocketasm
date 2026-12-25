// disasm.js - a 16-bit x86 disassembler (8086 .. 386 integer instructions, a few 486/Pentium ones, the x87 FPU), real mode.
// The text follows ndisasm's syntax (lowercase, 0x hex, absolute jump targets, `byte +0x5` for sign-extended bytes), so
// it can be compared with ndisasm; memory operands get a size where nothing else says it (`inc word [bx]`).
//
// disasm(read, ip, opts?) decodes one instruction. `read(i)` returns the byte at offset i from the instruction's start
// (i = 0, 1, ...). `ip` is its offset in the code segment (for jump targets). Returns
// { len, text, mnem, target?, far? } where target is the IP a jump or call goes to (near) and far = [seg, off].

const R8 = ['al', 'cl', 'dl', 'bl', 'ah', 'ch', 'dh', 'bh'];
const R16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];
const R32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const SREG = ['es', 'cs', 'ss', 'ds', 'fs', 'gs', '?', '?'];
const CC = ['o', 'no', 'c', 'nc', 'z', 'nz', 'na', 'a', 's', 'ns', 'pe', 'po', 'l', 'nl', 'ng', 'g'];
const ALU = ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp'];
const SHIFT = ['rol', 'ror', 'rcl', 'rcr', 'shl', 'shr', 'sal', 'sar'];
const MEM16 = ['bx+si', 'bx+di', 'bp+si', 'bp+di', 'si', 'di', 'bp', 'bx'];
const SEG_PREFIX = { 0x26: 'es', 0x2e: 'cs', 0x36: 'ss', 0x3e: 'ds', 0x64: 'fs', 0x65: 'gs' };

// MMX `op mm, mm/m64` (0F xx)
const MMX = {
  0x60: 'punpcklbw', 0x61: 'punpcklwd', 0x62: 'punpckldq', 0x63: 'packsswb', 0x64: 'pcmpgtb', 0x65: 'pcmpgtw', 0x66: 'pcmpgtd', 0x67: 'packuswb',
  0x68: 'punpckhbw', 0x69: 'punpckhwd', 0x6a: 'punpckhdq', 0x6b: 'packssdw', 0x74: 'pcmpeqb', 0x75: 'pcmpeqw', 0x76: 'pcmpeqd',
  0xd1: 'psrlw', 0xd2: 'psrld', 0xd3: 'psrlq', 0xd5: 'pmullw', 0xd8: 'psubusb', 0xd9: 'psubusw', 0xdb: 'pand', 0xdc: 'paddusb', 0xdd: 'paddusw', 0xdf: 'pandn',
  0xe1: 'psraw', 0xe2: 'psrad', 0xe5: 'pmulhw', 0xe8: 'psubsb', 0xe9: 'psubsw', 0xeb: 'por', 0xec: 'paddsb', 0xed: 'paddsw', 0xef: 'pxor',
  0xf1: 'psllw', 0xf2: 'pslld', 0xf3: 'psllq', 0xf5: 'pmaddwd', 0xf8: 'psubb', 0xf9: 'psubw', 0xfa: 'psubd', 0xfc: 'paddb', 0xfd: 'paddw', 0xfe: 'paddd',
};

const hex = (v) => '0x' + v.toString(16);
const signed = (v, bits) => (v >= 2 ** (bits - 1) ? v - 2 ** bits : v);
const sx = (v) => (v < 0 ? '-' + hex(-v) : '+' + hex(v)); // +0x5 / -0x1

export function disasm(read, ip = 0, { bits = 16 } = {}) {
  const code32 = bits === 32;
  let i = 0;
  const b = () => read(i++) & 0xff;
  const w = () => { const lo = b(); return lo | (b() << 8); };
  const d = () => { const lo = w(); return (lo + w() * 0x10000) >>> 0; };
  let seg = null, o32 = code32, a32 = code32, rep = null, lock = false; // 66h/67h select the other size
  const prefixes = [];
  let op;
  for (;;) {
    op = b();
    if (SEG_PREFIX[op]) { seg = SEG_PREFIX[op]; prefixes.push(op); }
    else if (op === 0x66) { o32 = !code32; prefixes.push(op); }
    else if (op === 0x67) { a32 = !code32; prefixes.push(op); }
    else if (op === 0xf0) { lock = true; prefixes.push(op); }
    else if (op === 0xf2 || op === 0xf3) { rep = op; prefixes.push(op); }
    else break;
    if (i >= 14) break;
  }
  const RV = o32 ? R32 : R16;
  const has66 = prefixes.includes(0x66);
  // pushf, pusha, iret …: no suffix in the code's own size, `w` / `d` when 66h switches it (like ndisasm)
  const sizeSuffix = () => (has66 ? (o32 ? 'd' : 'w') : '');
  const vbits = o32 ? 32 : 16;
  const iv = () => (o32 ? d() : w());
  let segUsed = false;

  // ModRM: returns { mod, reg, rm, mem (text without size) | null, regNo }
  const modrm = () => {
    const m = b();
    const mod = m >> 6, reg = (m >> 3) & 7, rm = m & 7;
    if (mod === 3) return { mod, reg, rm, mem: null };
    let addr;
    if (!a32) {
      if (mod === 0 && rm === 6) addr = hex(w());
      else {
        addr = MEM16[rm];
        if (mod === 1) addr += sx(signed(b(), 8));
        else if (mod === 2) addr += sx(signed(w(), 16));
      }
    } else {
      let base = null, index = null, scale = 1, dispAlone = false;
      if (rm === 4) {
        const s = b();
        scale = 1 << (s >> 6);
        const idx = (s >> 3) & 7, bs = s & 7;
        if (idx !== 4) index = R32[idx];
        if (bs === 5 && mod === 0) dispAlone = true; else base = R32[bs];
      } else if (rm === 5 && mod === 0) dispAlone = true;
      else base = R32[rm];
      let disp = '';
      if (dispAlone) disp = hex(d());
      else if (mod === 1) disp = sx(signed(b(), 8));
      else if (mod === 2) disp = sx(signed(d(), 32));
      const parts = [];
      if (base) parts.push(base);
      if (index) parts.push(scale > 1 ? `${index}*${scale}` : index);
      addr = parts.join('+');
      if (dispAlone) addr = addr ? addr + '+' + disp : disp;
      else addr += disp;
    }
    segUsed = true;
    return { mod, reg, rm, mem: `[${seg ? seg + ':' : ''}${addr}]` };
  };
  const SIZE = { 8: 'byte ', 16: 'word ', 32: 'dword ' };
  // the r/m operand: a register of `bits`, or memory (with a size word when `sized`)
  const E = (m, bits, sized = false) => (m.mem === null ? (bits === 8 ? R8 : bits === 32 ? R32 : R16)[m.rm] : (sized ? SIZE[bits] : '') + m.mem);
  const G = (m, bits) => (bits === 8 ? R8 : bits === 32 ? R32 : R16)[m.reg];

  let mnem = '', ops = [], target, far;
  const set = (mn, ...o) => { mnem = mn; ops = o; };
  const rel = (n) => { target = (ip + i + n) & (code32 ? 0xffffffff : 0xffff); target >>>= 0; return hex(target); };
  const strOp = (base, byte) => (byte ? base + 'b' : base + (o32 ? 'd' : 'w'));

  if (op < 0x40 && (op & 7) < 6) {
    const k = op >> 3, form = op & 7;
    if (form === 0) { const m = modrm(); set(ALU[k], E(m, 8), G(m, 8)); }
    else if (form === 1) { const m = modrm(); set(ALU[k], E(m, vbits), G(m, vbits)); }
    else if (form === 2) { const m = modrm(); set(ALU[k], G(m, 8), E(m, 8)); }
    else if (form === 3) { const m = modrm(); set(ALU[k], G(m, vbits), E(m, vbits)); }
    else if (form === 4) set(ALU[k], 'al', hex(b()));
    else set(ALU[k], RV[0], hex(iv()));
  } else if (op < 0x40) {
    const t = { 0x06: 'push es', 0x07: 'pop es', 0x0e: 'push cs', 0x16: 'push ss', 0x17: 'pop ss', 0x1e: 'push ds', 0x1f: 'pop ds', 0x27: 'daa', 0x2f: 'das', 0x37: 'aaa', 0x3f: 'aas' };
    if (op === 0x0f) return twoByte();
    const [mn, ...o] = (t[op] || '').split(' ');
    set(mn, ...o);
  } else if (op < 0x48) set('inc', RV[op & 7]);
  else if (op < 0x50) set('dec', RV[op & 7]);
  else if (op < 0x58) set('push', RV[op & 7]);
  else if (op < 0x60) set('pop', RV[op & 7]);
  else if (op === 0x60) set('pusha' + sizeSuffix());
  else if (op === 0x61) set('popa' + sizeSuffix());
  else if (op === 0x62) { const m = modrm(); if (m.mem === null) return bad(); set('bound', G(m, vbits), m.mem); }
  else if (op === 0x63) { const m = modrm(); set('arpl', E(m, 16), G(m, 16)); } // protected mode only
  else if (op === 0x68) set('push', (o32 ? 'dword ' : 'word ') + hex(iv()));
  else if (op === 0x6a) { set('push', 'byte ' + sx(signed(b(), 8))); if (has66) mnem = (o32 ? 'o32' : 'o16') + ' push'; }
  else if (op === 0x69) { const m = modrm(); set('imul', G(m, vbits), E(m, vbits), (o32 ? 'dword ' : 'word ') + hex(iv())); }
  else if (op === 0x6b) { const m = modrm(); set('imul', G(m, vbits), E(m, vbits), 'byte ' + sx(signed(b(), 8))); }
  else if (op >= 0x6c && op <= 0x6f) set(strOp(op < 0x6e ? 'ins' : 'outs', !(op & 1)));
  else if (op >= 0x70 && op < 0x80) set('j' + CC[op & 15], rel(signed(read(i++) & 0xff, 8) + 0));
  else if (op >= 0x80 && op <= 0x83) {
    const m = modrm();
    const bits = op & 1 ? vbits : 8;
    const imm = op === 0x83 ? 'byte ' + sx(signed(b(), 8)) : bits === 8 ? hex(b()) : hex(iv());
    set(ALU[m.reg], E(m, bits, true), imm);
  } else if (op === 0x84 || op === 0x85) { const m = modrm(); const bits = op & 1 ? vbits : 8; set('test', E(m, bits), G(m, bits)); }
  else if (op === 0x86 || op === 0x87) { const m = modrm(); const bits = op & 1 ? vbits : 8; set('xchg', E(m, bits), G(m, bits)); }
  else if (op >= 0x88 && op <= 0x8b) {
    const m = modrm(); const bits = op & 1 ? vbits : 8;
    if (op & 2) set('mov', G(m, bits), E(m, bits)); else set('mov', E(m, bits), G(m, bits));
  } else if (op === 0x8c) { const m = modrm(); set('mov', E(m, m.mem ? 16 : vbits), SREG[m.reg]); }
  else if (op === 0x8d) { const m = modrm(); if (m.mem === null) return bad(); set('lea', G(m, vbits), m.mem); }
  else if (op === 0x8e) { const m = modrm(); set('mov', SREG[m.reg], E(m, m.mem ? 16 : vbits)); }
  else if (op === 0x8f) { const m = modrm(); set('pop', E(m, vbits, true)); }
  else if (op === 0x90) set(rep === 0xf3 ? 'pause' : has66 ? 'xchg' : 'nop', ...(has66 && rep !== 0xf3 ? [RV[0], RV[0]] : []));
  else if (op >= 0x91 && op <= 0x97) set('xchg', RV[0], RV[op & 7]);
  else if (op === 0x98) set(o32 ? 'cwde' : 'cbw');
  else if (op === 0x99) set(o32 ? 'cdq' : 'cwd');
  else if (op === 0x9a || op === 0xea) {
    const off = iv(), sg = w();
    far = [sg, off];
    set(op === 0x9a ? 'call' : 'jmp', `${hex(sg)}:${hex(off)}`);
  } else if (op === 0x9b && waitForm()) { /* fstsw, fstcw, finit … (wait + the no-wait form) */ }
  else if (op >= 0x9b && op <= 0x9f) set(['wait', 'pushf' + sizeSuffix(), 'popf' + sizeSuffix(), 'sahf', 'lahf'][op - 0x9b]);
  else if (op >= 0xa0 && op <= 0xa3) {
    const addr = `[${seg ? seg + ':' : ''}${hex(a32 ? d() : w())}]`; segUsed = true;
    const r = op & 1 ? RV[0] : 'al';
    if (op & 2) set('mov', addr, r); else set('mov', r, addr);
  } else if (op >= 0xa4 && op <= 0xaf && op !== 0xa8 && op !== 0xa9) {
    const names = { 0xa4: 'movs', 0xa6: 'cmps', 0xaa: 'stos', 0xac: 'lods', 0xae: 'scas' };
    set(strOp(names[op & 0xfe], !(op & 1)));
  } else if (op === 0xa8) set('test', 'al', hex(b()));
  else if (op === 0xa9) set('test', RV[0], hex(iv()));
  else if (op >= 0xb0 && op < 0xb8) set('mov', R8[op & 7], hex(b()));
  else if (op >= 0xb8 && op < 0xc0) set('mov', RV[op & 7], hex(iv()));
  else if (op === 0xc0 || op === 0xc1 || (op >= 0xd0 && op <= 0xd3)) {
    const m = modrm();
    const bits = op & 1 ? vbits : 8;
    const cnt = op <= 0xc1 ? 'byte ' + hex(b()) : op <= 0xd1 ? '1' : 'cl';
    set(SHIFT[m.reg], E(m, bits, true), cnt);
  } else if (op === 0xc2 || op === 0xca) set(op === 0xc2 ? 'ret' : 'retf', hex(w()));
  else if (op === 0xc3) set('ret');
  else if (op === 0xcb) set('retf');
  else if (op === 0xc4 || op === 0xc5) { const m = modrm(); if (m.mem === null) return bad(); set(op === 0xc4 ? 'les' : 'lds', G(m, vbits), m.mem); }
  else if (op === 0xc6 || op === 0xc7) {
    const m = modrm();
    if (m.reg !== 0) return bad();
    const bits = op & 1 ? vbits : 8;
    set('mov', E(m, bits, true), bits === 8 ? hex(b()) : hex(iv()));
  } else if (op === 0xc8) { const a = w(); set('enter', hex(a), hex(b())); }
  else if (op === 0xc9) set('leave');
  else if (op === 0xcc) set('int3');
  else if (op === 0xcd) set('int', hex(b()));
  else if (op === 0xce) set('into');
  else if (op === 0xcf) set('iret' + sizeSuffix());
  else if (op === 0xd4 || op === 0xd5) { const n = b(); set(op === 0xd4 ? 'aam' : 'aad', ...(n === 10 ? [] : [hex(n)])); }
  else if (op === 0xd6) set('salc');
  else if (op === 0xd7) set('xlatb');
  else if (op >= 0xd8 && op <= 0xdf) { if (!fpu(op)) return bad(); }
  else if (op >= 0xe0 && op <= 0xe3) {
    const n = signed(b(), 8);
    set(op === 0xe3 ? (a32 ? 'jecxz' : 'jcxz') : ['loopne', 'loope', 'loop'][op - 0xe0], rel(n));
  } else if (op === 0xe4 || op === 0xe5) set('in', op & 1 ? RV[0] : 'al', hex(b()));
  else if (op === 0xe6 || op === 0xe7) { const p = hex(b()); set('out', p, op & 1 ? RV[0] : 'al'); }
  else if (op === 0xe8 || op === 0xe9) { const n = o32 ? signed(d(), 32) : signed(w(), 16); set(op === 0xe8 ? 'call' : 'jmp', rel(n)); }
  else if (op === 0xeb) set('jmp', 'short ' + rel(signed(b(), 8)));
  else if (op === 0xec || op === 0xed) set('in', op & 1 ? RV[0] : 'al', 'dx');
  else if (op === 0xee || op === 0xef) set('out', 'dx', op & 1 ? RV[0] : 'al');
  else if (op === 0xf1) set('int1');
  else if (op === 0xf4) set('hlt');
  else if (op === 0xf5) set('cmc');
  else if (op === 0xf6 || op === 0xf7) {
    const m = modrm();
    const bits = op & 1 ? vbits : 8;
    const names = ['test', 'test', 'not', 'neg', 'mul', 'imul', 'div', 'idiv'];
    if (m.reg < 2) set('test', E(m, bits, true), bits === 8 ? hex(b()) : hex(iv()));
    else set(names[m.reg], E(m, bits, true));
  } else if (op >= 0xf8 && op <= 0xfd) set(['clc', 'stc', 'cli', 'sti', 'cld', 'std'][op - 0xf8]);
  else if (op === 0xfe) { const m = modrm(); if (m.reg > 1) return bad(); set(m.reg ? 'dec' : 'inc', E(m, 8, true)); }
  else if (op === 0xff) {
    const m = modrm();
    switch (m.reg) {
      case 0: set('inc', E(m, vbits, true)); break;
      case 1: set('dec', E(m, vbits, true)); break;
      case 2: set('call', E(m, vbits)); break;
      case 3: if (m.mem === null) return bad(); set('call', 'far ' + m.mem); break;
      case 4: set('jmp', E(m, vbits)); break;
      case 5: if (m.mem === null) return bad(); set('jmp', 'far ' + m.mem); break;
      case 6: set('push', E(m, vbits, true)); break;
      default: return bad();
    }
  } else return bad();
  return finish();

  function twoByte() {
    const op2 = b();
    if (op2 >= 0x80 && op2 < 0x90) { const n = o32 ? signed(d(), 32) : signed(w(), 16); set('j' + CC[op2 & 15], 'near ' + rel(n)); }
    else if (op2 >= 0x90 && op2 < 0xa0) { const m = modrm(); set('set' + CC[op2 & 15], E(m, 8, true)); }
    else if (op2 >= 0xc8 && op2 <= 0xcf) set('bswap', R32[op2 & 7]);
    else if (op2 >= 0x40 && op2 < 0x50) { const m = modrm(); set('cmov' + CC[op2 & 15], G(m, vbits), E(m, vbits)); }
    else if (!has66 && MMX[op2]) { const m = modrm(); set(MMX[op2], 'mm' + m.reg, m.mem ?? 'mm' + m.rm); }
    else if (!has66 && op2 >= 0x71 && op2 <= 0x73) {
      const m = modrm();
      const name = { 0x71: ['psrlw', 'psraw', 'psllw'], 0x72: ['psrld', 'psrad', 'pslld'], 0x73: ['psrlq', null, 'psllq'] }[op2][(m.reg - 2) / 2];
      if (m.mem !== null || ![2, 4, 6].includes(m.reg) || !name) return bad();
      set(name, 'mm' + m.rm, hex(b()));
    } else if (!has66 && (op2 === 0x6e || op2 === 0x7e)) { const m = modrm(); const rm = m.mem === null ? R32[m.rm] : 'dword ' + m.mem; if (op2 === 0x6e) set('movd', 'mm' + m.reg, rm); else set('movd', rm, 'mm' + m.reg); }
    else if (!has66 && (op2 === 0x6f || op2 === 0x7f)) { const m = modrm(); const rm = m.mem ?? 'mm' + m.rm; if (op2 === 0x6f) set('movq', 'mm' + m.reg, rm); else set('movq', rm, 'mm' + m.reg); }
    else if (op2 === 0x77) set('emms');
    else if (op2 === 0x00 || op2 === 0x01) { // sldt str lldt ltr verr verw / sgdt sidt lgdt lidt smsw lmsw invlpg
      const m = modrm();
      const name = (op2 ? ['sgdt', 'sidt', 'lgdt', 'lidt', 'smsw', null, 'lmsw', 'invlpg'] : ['sldt', 'str', 'lldt', 'ltr', 'verr', 'verw', null, null])[m.reg];
      if (!name || (m.mem === null && op2 === 1 && m.reg < 4) || (m.mem === null && m.reg === 7)) return bad();
      const stores = name === 'smsw' || name === 'sldt' || name === 'str';
      set(name, m.mem ?? (stores ? RV : R16)[m.rm]);
    } else if (op2 >= 0x20 && op2 <= 0x23) { // mov r32, crN / drN and back
      const m = modrm();
      const sys = (op2 & 1 ? 'dr' : 'cr') + m.reg;
      if (op2 & 2) set('mov', sys, R32[m.rm]); else set('mov', R32[m.rm], sys);
    }
    else if (op2 === 0xc7) { const m = modrm(); if (m.mem === null || m.reg !== 1) return bad(); set('cmpxchg8b', 'qword ' + m.mem); }
    else {
      const simple = { 0x0b: 'ud2', 0x31: 'rdtsc', 0xa2: 'cpuid', 0x06: 'clts', 0x08: 'invd', 0x09: 'wbinvd', 0xa0: 'push fs', 0xa1: 'pop fs', 0xa8: 'push gs', 0xa9: 'pop gs' };
      if (simple[op2]) { const [mn, ...o] = simple[op2].split(' '); set(mn, ...o); }
      else if ([0xa3, 0xab, 0xb3, 0xbb].includes(op2)) { const m = modrm(); set({ 0xa3: 'bt', 0xab: 'bts', 0xb3: 'btr', 0xbb: 'btc' }[op2], E(m, vbits), G(m, vbits)); }
      else if (op2 === 0xba) { const m = modrm(); if (m.reg < 4) return bad(); set(['bt', 'bts', 'btr', 'btc'][m.reg - 4], E(m, vbits, true), 'byte ' + hex(b())); }
      else if (op2 === 0xa4 || op2 === 0xac) { const m = modrm(); set(op2 === 0xa4 ? 'shld' : 'shrd', E(m, vbits), G(m, vbits), hex(b())); }
      else if (op2 === 0xa5 || op2 === 0xad) { const m = modrm(); set(op2 === 0xa5 ? 'shld' : 'shrd', E(m, vbits), G(m, vbits), 'cl'); }
      else if (op2 === 0xaf) { const m = modrm(); set('imul', G(m, vbits), E(m, vbits)); }
      else if (op2 === 0xb6 || op2 === 0xbe) { const m = modrm(); set(op2 === 0xb6 ? 'movzx' : 'movsx', G(m, vbits), E(m, 8, true)); }
      else if (op2 === 0xb7 || op2 === 0xbf) { const m = modrm(); set(op2 === 0xb7 ? 'movzx' : 'movsx', G(m, vbits), E(m, 16, true)); }
      else if (op2 === 0x02 || op2 === 0x03) { const m = modrm(); set(op2 === 0x02 ? 'lar' : 'lsl', G(m, vbits), E(m, 16)); }
      else if (op2 === 0xbc || op2 === 0xbd) { const m = modrm(); set(op2 === 0xbc ? 'bsf' : 'bsr', G(m, vbits), E(m, vbits)); }
      else if (op2 === 0xb0 || op2 === 0xb1) { const m = modrm(); const bits = op2 & 1 ? vbits : 8; set('cmpxchg', E(m, bits), G(m, bits)); }
      else if (op2 === 0xc0 || op2 === 0xc1) { const m = modrm(); const bits = op2 & 1 ? vbits : 8; set('xadd', E(m, bits), G(m, bits)); }
      else if (op2 === 0xb2 || op2 === 0xb4 || op2 === 0xb5) { const m = modrm(); if (m.mem === null) return bad(); set({ 0xb2: 'lss', 0xb4: 'lfs', 0xb5: 'lgs' }[op2], G(m, vbits), m.mem); }
      else if (op2 === 0xff) set('ud0');
      else return bad();
    }
    return finish();
  }

  // x87 (D8-DF): sets the instruction; false for an encoding that isn't one
  function fpu(op) {
    const m = modrm();
    const st = 'st' + m.rm, n = m.reg;
    const ARITH = ['fadd', 'fmul', 'fcom', 'fcomp', 'fsub', 'fsubr', 'fdiv', 'fdivr'];
    const INT = ['fiadd', 'fimul', 'ficom', 'ficomp', 'fisub', 'fisubr', 'fidiv', 'fidivr'];
    if (m.mem !== null) {
      const t = {
        0xd8: [ARITH[n], 'dword '], 0xdc: [ARITH[n], 'qword '], 0xda: [INT[n], 'dword '], 0xde: [INT[n], 'word '],
        0xd9: [['fld', 'dword '], null, ['fst', 'dword '], ['fstp', 'dword '], ['fldenv', ''], ['fldcw', ''], ['fnstenv', ''], ['fnstcw', '']][n],
        0xdb: [['fild', 'dword '], ['fisttp', 'dword '], ['fist', 'dword '], ['fistp', 'dword '], null, ['fld', 'tword '], null, ['fstp', 'tword ']][n],
        0xdd: [['fld', 'qword '], ['fisttp', 'qword '], ['fst', 'qword '], ['fstp', 'qword '], ['frstor', ''], null, ['fnsave', ''], ['fnstsw', '']][n],
        0xdf: [['fild', 'word '], ['fisttp', 'word '], ['fist', 'word '], ['fistp', 'word '], ['fbld', 'tword '], ['fild', 'qword '], ['fbstp', 'tword '], ['fistp', 'qword ']][n],
      }[op];
      if (!t) return false;
      set(t[0], t[1] + m.mem);
      return true;
    }
    const r = m.rm;
    switch (op) {
      case 0xd8: set(ARITH[n], st); return true;
      case 0xdc: if (n === 2 || n === 3) return false; set(ARITH[n >= 4 ? n ^ 1 : n], 'to ' + st); return true;
      case 0xde:
        if (n === 3) { if (r !== 1) return false; set('fcompp'); return true; }
        if (n === 2) return false;
        set(ARITH[n >= 4 ? n ^ 1 : n] + 'p', st); return true;
      case 0xd9:
        if (n === 0) { set('fld', st); return true; }
        if (n === 1) { set('fxch', st); return true; }
        if (n === 2) { if (r) return false; set('fnop'); return true; }
        if (n === 3) return false;
        { const t = [['fchs', 'fabs', null, null, 'ftst', 'fxam', null, null], ['fld1', 'fldl2t', 'fldl2e', 'fldpi', 'fldlg2', 'fldln2', 'fldz', null],
          ['f2xm1', 'fyl2x', 'fptan', 'fpatan', 'fxtract', 'fprem1', 'fdecstp', 'fincstp'], ['fprem', 'fyl2xp1', 'fsqrt', 'fsincos', 'frndint', 'fscale', 'fsin', 'fcos']][n - 4][r];
        if (!t) return false; set(t); return true; }
      case 0xda:
        if (n < 4) { set(['fcmovb', 'fcmove', 'fcmovbe', 'fcmovu'][n], st); return true; }
        if (n === 5 && r === 1) { set('fucompp'); return true; }
        return false;
      case 0xdb:
        if (n < 4) { set(['fcmovnb', 'fcmovne', 'fcmovnbe', 'fcmovnu'][n], st); return true; }
        if (n === 4) { const t = ['fneni', 'fndisi', 'fnclex', 'fninit', 'fsetpm'][r]; if (!t) return false; set(t); return true; }
        if (n === 5 || n === 6) { set(n === 5 ? 'fucomi' : 'fcomi', st); return true; }
        return false;
      case 0xdd: { const t = ['ffree', null, 'fst', 'fstp', 'fucom', 'fucomp'][n]; if (!t) return false; set(t, st); return true; }
      case 0xdf:
        if (n === 0) { set('ffreep', st); return true; }
        if (n === 4 && r === 0) { set('fnstsw', 'ax'); return true; }
        if (n === 5 || n === 6) { set(n === 5 ? 'fucomip' : 'fcomip', st); return true; }
        return false;
    }
    return false;
  }

  // 9Bh (wait) in front of fnstsw/fnstcw/fnstenv/fnsave/fninit/fnclex/feni/fdisi: one instruction (fstsw …)
  function waitForm() {
    let k = i; // (segment and address-size prefixes may come between)
    while (SEG_PREFIX[read(k) & 0xff] || (read(k) & 0xff) === 0x67 || (read(k) & 0xff) === 0x66) k++;
    const op2 = read(k) & 0xff, m2 = read(k + 1) & 0xff, reg = (m2 >> 3) & 7, isMem = m2 < 0xc0;
    let name = null;
    if (op2 === 0xd9 && isMem && (reg === 6 || reg === 7)) name = reg === 6 ? 'fstenv' : 'fstcw';
    else if (op2 === 0xdd && isMem && (reg === 6 || reg === 7)) name = reg === 6 ? 'fsave' : 'fstsw';
    else if (op2 === 0xdf && m2 === 0xe0) name = 'fstsw';
    else if (op2 === 0xdb && m2 >= 0xe0 && m2 <= 0xe3) name = ['feni', 'fdisi', 'fclex', 'finit'][m2 - 0xe0];
    if (!name) return false;
    for (; i < k; i++) { const p = read(i) & 0xff; if (SEG_PREFIX[p]) seg = SEG_PREFIX[p]; else if (p === 0x67) a32 = !code32; else o32 = !code32; }
    i++;
    fpu(op2);
    mnem = name;
    return true;
  }

  function bad() {
    // not an instruction we know: one byte of data (the first prefix or opcode byte)
    return { len: 1, text: `db ${hex(read(0) & 0xff)}`, mnem: 'db', bad: true };
  }

  function finish() {
    const pre = [];
    if (lock) pre.push('lock');
    if (rep) {
      const str = /^(movs|cmps|stos|lods|scas|ins|outs)[bwd]$/.test(mnem);
      if (str) pre.push(rep === 0xf2 ? 'repne' : /^(cmps|scas)/.test(mnem) ? 'repe' : 'rep');
      else if (mnem !== 'pause') pre.push(rep === 0xf2 ? 'repne' : 'rep');
    }
    if (seg && !segUsed) pre.push(seg); // a segment prefix that no memory operand shows: `cs xlatb`, `es lodsb`
    const text = [...pre, mnem].join(' ') + (ops.length ? ' ' + ops.join(',') : '');
    const res = { len: i, text, mnem };
    if (target !== undefined) res.target = target;
    if (far) res.far = far;
    return res;
  }
}

/**
 * Disassembles `count` instructions at seg:ip of `mem`. Returns [{ lin, ip, len, bytes, text }]. opts: base (the code
 * segment's linear base; default seg * 16) and bits (16 or 32: a protected-mode code segment).
 */
export function disasmMem(mem, seg, ip, count, { base = seg << 4, bits = 16 } = {}) {
  const out = [];
  const mask = bits === 32 ? 0xffffffff : 0xffff, amask = bits === 32 || base > 0xfffff ? 0xffffff : 0xfffff;
  const at = (ip2) => ((base + (ip2 & mask)) >>> 0) & amask;
  for (let n = 0; n < count; n++) {
    const r = disasm((k) => mem[at(ip + k)] ?? 0, ip, { bits });
    out.push({ lin: at(ip), ip, len: r.len, bytes: Array.from({ length: r.len }, (_, k) => mem[at(ip + k)] ?? 0), text: r.text, target: r.target, bad: !!r.bad });
    ip = ((ip + r.len) & mask) >>> 0;
  }
  return out;
}
