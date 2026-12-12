// cpu.js - 16-bit real mode x86 interpreter (8086/186 + common 386 instructions)

export const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, TF = 256, IF = 512, DF = 1024, OF = 2048;
export const ES = 0, CS = 1, SS = 2, DS = 3, FS = 4, GS = 5;
export const BIOS_SEG = 0xf000;
export const BIOS_BASE = 0xff00; // F000:FF00 + n is the default handler stub of interrupt n

const PARITY = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let p = 0;
  for (let b = 0; b < 8; b++) p ^= (i >> b) & 1;
  PARITY[i] = p ? 0 : PF;
}

const MASK = [0, 0xff, 0xffff, 0, 0xffffffff];
const SIGN = [0, 0x80, 0x8000, 0, 0x80000000];
const sx = (v, sz) => (sz === 1 ? (v << 24) >> 24 : sz === 2 ? (v << 16) >> 16 : v | 0);

export class CPU {
  /**
   * @param {Uint8Array} mem  1 MiB of memory
   * @param {{portIn(port:number,size:number):number, portOut(port:number,size:number,v:number):void, hle(cpu:CPU,n:number):boolean}} hooks
   */
  constructor(mem, hooks) {
    this.mem = mem;
    this.hooks = hooks;
    this.r = new Uint32Array(8); // eax ecx edx ebx esp ebp esi edi
    this.s = new Uint16Array(6); // es cs ss ds fs gs
    this.ip = 0;
    this.fl = 2;
    this.icount = 0;
    this.halted = false;
    this.waiting = false;
    this.error = null;
    this.breakHit = false;
    this.segOv = -1;
    this.a32 = false;
    this.mod = 0; this.regf = 0; this.rmf = 0; this.eaSeg = 0; this.eaOff = 0;
  }

  reset() {
    this.r.fill(0); this.s.fill(0); this.ip = 0; this.fl = 2; this.icount = 0;
    this.halted = false; this.waiting = false; this.error = null;
  }

  fault(msg) {
    this.error = `${msg} at ${hex4(this.s[CS])}:${hex4(this.ip)}`;
    this.halted = true;
  }

  /* ------------------------------------------------------------ memory */

  lin(seg, off) { return ((this.s[seg] << 4) + (off & 0xffff)) & 0xfffff; }
  linIP() { return ((this.s[CS] << 4) + this.ip) & 0xfffff; }

  rb(seg, off) { return this.mem[this.lin(seg, off)]; }
  wb(seg, off, v) { this.mem[this.lin(seg, off)] = v; }
  rw(seg, off) {
    const o = off & 0xffff;
    if (o < 0xffff) { const a = ((this.s[seg] << 4) + o) & 0xfffff; return a < 0xfffff ? this.mem[a] | (this.mem[a + 1] << 8) : this.mem[a] | (this.mem[0] << 8); }
    return this.rb(seg, o) | (this.rb(seg, o + 1) << 8);
  }
  ww(seg, off, v) {
    const o = off & 0xffff;
    if (o < 0xffff) { const a = ((this.s[seg] << 4) + o) & 0xfffff; if (a < 0xfffff) { this.mem[a] = v; this.mem[a + 1] = v >> 8; return; } }
    this.wb(seg, o, v); this.wb(seg, o + 1, v >> 8);
  }
  rd(seg, off) { return (this.rw(seg, off) | (this.rw(seg, off + 2) << 16)) >>> 0; }
  wd(seg, off, v) { this.ww(seg, off, v & 0xffff); this.ww(seg, off + 2, v >>> 16); }
  rdm(seg, off, sz) { return sz === 1 ? this.rb(seg, off) : sz === 2 ? this.rw(seg, off) : this.rd(seg, off); }
  wrm(seg, off, sz, v) { if (sz === 1) this.wb(seg, off, v); else if (sz === 2) this.ww(seg, off, v); else this.wd(seg, off, v); }

  fetch8() { const v = this.mem[((this.s[CS] << 4) + this.ip) & 0xfffff]; this.ip = (this.ip + 1) & 0xffff; return v; }
  fetch16() { const lo = this.fetch8(); return lo | (this.fetch8() << 8); }
  fetch32() { return (this.fetch16() | (this.fetch16() << 16)) >>> 0; }
  fetchImm(sz) { return sz === 1 ? this.fetch8() : sz === 2 ? this.fetch16() : this.fetch32(); }

  /* ------------------------------------------------------------ registers */

  getReg(n, sz) {
    if (sz === 1) return n < 4 ? this.r[n] & 0xff : (this.r[n - 4] >>> 8) & 0xff;
    return sz === 2 ? this.r[n] & 0xffff : this.r[n];
  }
  setReg(n, sz, v) {
    if (sz === 1) {
      if (n < 4) this.r[n] = (this.r[n] & 0xffffff00) | (v & 0xff);
      else this.r[n - 4] = (this.r[n - 4] & 0xffff00ff) | ((v & 0xff) << 8);
    } else if (sz === 2) this.r[n] = (this.r[n] & 0xffff0000) | (v & 0xffff);
    else this.r[n] = v;
  }
  get ax() { return this.r[0] & 0xffff; }
  get sp() { return this.r[4] & 0xffff; }
  set sp(v) { this.r[4] = (this.r[4] & 0xffff0000) | (v & 0xffff); }

  push(v, sz) {
    const sp = (this.sp - sz) & 0xffff;
    this.sp = sp;
    this.wrm(SS, sp, sz, v);
  }
  pop(sz) {
    const sp = this.sp;
    const v = this.rdm(SS, sp, sz);
    this.sp = sp + sz;
    return v;
  }

  /** Modify the FLAGS image that an INT pushed on the stack (used by BIOS/DOS emulation to return flags). */
  setStackedFlags(mask, val) {
    const a = (this.sp + 4) & 0xffff;
    const f = this.rw(SS, a);
    this.ww(SS, a, (f & ~mask) | (val & mask));
  }

  /* ------------------------------------------------------------ ModRM */

  modrm() {
    const m = this.fetch8();
    this.mod = m >> 6; this.regf = (m >> 3) & 7; this.rmf = m & 7;
    if (this.mod === 3) return;
    let seg = DS, off = 0;
    if (!this.a32) {
      const r = this.r;
      switch (this.rmf) {
        case 0: off = r[3] + r[6]; break;
        case 1: off = r[3] + r[7]; break;
        case 2: off = r[5] + r[6]; seg = SS; break;
        case 3: off = r[5] + r[7]; seg = SS; break;
        case 4: off = r[6]; break;
        case 5: off = r[7]; break;
        case 6: if (this.mod === 0) { off = this.fetch16(); } else { off = r[5]; seg = SS; } break;
        default: off = r[3];
      }
      if (this.mod === 1) off += (this.fetch8() << 24) >> 24;
      else if (this.mod === 2) off += this.fetch16();
      off &= 0xffff;
    } else {
      let base = this.rmf;
      let idx = -1, scale = 0;
      if (base === 4) {
        const sib = this.fetch8();
        scale = sib >> 6; idx = (sib >> 3) & 7; base = sib & 7;
        if (idx === 4) idx = -1;
      }
      if (this.mod === 0 && base === 5) off = this.fetch32();
      else { off = this.r[base]; if (base === 4 || base === 5) seg = SS; }
      if (idx >= 0) off += this.r[idx] * (1 << scale);
      if (this.mod === 1) off += (this.fetch8() << 24) >> 24;
      else if (this.mod === 2) off += this.fetch32();
      off = off >>> 0;
      off &= 0xffff; // real mode: offsets wrap at 64K
    }
    this.eaSeg = this.segOv >= 0 ? this.segOv : seg;
    this.eaOff = off;
  }
  readRM(sz) { return this.mod === 3 ? this.getReg(this.rmf, sz) : this.rdm(this.eaSeg, this.eaOff, sz); }
  writeRM(sz, v) { if (this.mod === 3) this.setReg(this.rmf, sz, v); else this.wrm(this.eaSeg, this.eaOff, sz, v); }

  /* ------------------------------------------------------------ ALU */

  alu(op, a, b, sz) {
    const mask = MASK[sz], sign = SIGN[sz];
    let f = this.fl & ~(CF | PF | AF | ZF | SF | OF);
    let r, cf = 0;
    switch (op) {
      case 0: { const t = a + b; r = (t & mask) >>> 0; cf = t > mask ? 1 : 0; if ((a ^ r) & (b ^ r) & sign) f |= OF; if ((a ^ b ^ r) & 0x10) f |= AF; break; }
      case 2: { const c = this.fl & CF; const t = a + b + c; r = (t & mask) >>> 0; cf = t > mask ? 1 : 0; if ((a ^ r) & (b ^ r) & sign) f |= OF; if ((a ^ b ^ r) & 0x10) f |= AF; break; }
      case 5: case 7: { const t = a - b; r = (t & mask) >>> 0; cf = a < b ? 1 : 0; if ((a ^ b) & (a ^ r) & sign) f |= OF; if ((a ^ b ^ r) & 0x10) f |= AF; break; }
      case 3: { const c = this.fl & CF; const t = a - b - c; r = (t & mask) >>> 0; cf = a < b + c ? 1 : 0; if ((a ^ b) & (a ^ r) & sign) f |= OF; if ((a ^ b ^ r) & 0x10) f |= AF; break; }
      case 1: r = (a | b) >>> 0; break;
      case 4: r = (a & b) >>> 0; break;
      default: r = (a ^ b) >>> 0; break; // 6: xor
    }
    if (cf) f |= CF;
    if (r === 0) f |= ZF;
    if (r & sign) f |= SF;
    f |= PARITY[r & 0xff];
    this.fl = f;
    return r;
  }

  incdec(v, sz, dec) {
    const mask = MASK[sz], sign = SIGN[sz];
    let f = this.fl & ~(PF | AF | ZF | SF | OF);
    const r = ((dec ? v - 1 : v + 1) & mask) >>> 0;
    if (dec ? v === sign : r === sign) f |= OF;
    if ((v ^ 1 ^ r) & 0x10) f |= AF;
    if (r === 0) f |= ZF;
    if (r & sign) f |= SF;
    f |= PARITY[r & 0xff];
    this.fl = f;
    return r;
  }

  setSZP(r, sz, f) {
    if (r === 0) f |= ZF;
    if (r & SIGN[sz]) f |= SF;
    return f | PARITY[r & 0xff];
  }

  shift(op, v, cnt, sz) {
    const bits = sz * 8, mask = MASK[sz], sign = SIGN[sz];
    cnt &= 31;
    if (cnt === 0) return v;
    let f = this.fl, r, cf, of;
    switch (op) {
      case 0: { // rol
        const c = cnt % bits;
        r = c ? ((((v << c) | (v >>> (bits - c))) & mask) >>> 0) : v;
        cf = r & 1; of = ((r >>> (bits - 1)) & 1) ^ cf;
        f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        break;
      }
      case 1: { // ror
        const c = cnt % bits;
        r = c ? ((((v >>> c) | (v << (bits - c))) & mask) >>> 0) : v;
        cf = (r >>> (bits - 1)) & 1; of = ((r >>> (bits - 1)) ^ (r >>> (bits - 2))) & 1;
        f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        break;
      }
      case 2: { // rcl
        r = v; cf = f & CF;
        for (let i = cnt % (bits + 1); i > 0; i--) { const n = (r >>> (bits - 1)) & 1; r = (((r << 1) | cf) & mask) >>> 0; cf = n; }
        of = ((r >>> (bits - 1)) & 1) ^ cf;
        f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        break;
      }
      case 3: { // rcr
        r = v; cf = f & CF;
        of = ((r >>> (bits - 1)) & 1) ^ cf;
        for (let i = cnt % (bits + 1); i > 0; i--) { const n = r & 1; r = ((r >>> 1) | (cf << (bits - 1))) >>> 0; cf = n; }
        f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        break;
      }
      case 4: case 6: { // shl
        cf = cnt <= bits ? (v >>> (bits - cnt)) & 1 : 0;
        r = cnt >= bits ? 0 : (((v << cnt) & mask) >>> 0);
        of = ((r & sign) ? 1 : 0) ^ cf;
        f = this.setSZP(r, sz, f & ~(CF | PF | ZF | SF | OF | AF));
        if (cf) f |= CF;
        if (of) f |= OF;
        break;
      }
      case 5: { // shr
        cf = cnt <= bits ? (v >>> (cnt - 1)) & 1 : 0;
        r = cnt >= bits ? 0 : v >>> cnt;
        of = (v & sign) ? 1 : 0;
        f = this.setSZP(r, sz, f & ~(CF | PF | ZF | SF | OF | AF));
        if (cf) f |= CF;
        if (of) f |= OF;
        break;
      }
      default: { // sar
        const sv = sx(v, sz);
        if (cnt >= bits) { r = sv < 0 ? mask : 0; cf = sv < 0 ? 1 : 0; }
        else { r = ((sv >> cnt) & mask) >>> 0; cf = (sv >> (cnt - 1)) & 1; }
        f = this.setSZP(r, sz, f & ~(CF | PF | ZF | SF | OF | AF));
        if (cf) f |= CF;
        break;
      }
    }
    this.fl = f;
    return r;
  }

  /* ------------------------------------------------------------ flow control */

  cond(cc) {
    const f = this.fl;
    let r;
    switch (cc >> 1) {
      case 0: r = f & OF; break;
      case 1: r = f & CF; break;
      case 2: r = f & ZF; break;
      case 3: r = f & (CF | ZF); break;
      case 4: r = f & SF; break;
      case 5: r = f & PF; break;
      case 6: r = ((f & SF) !== 0) !== ((f & OF) !== 0); break;
      default: r = (f & ZF) || (((f & SF) !== 0) !== ((f & OF) !== 0)); break;
    }
    return (cc & 1) ? !r : !!r;
  }

  /** Software or hardware interrupt: push FLAGS/CS/IP and jump through the vector table. */
  intr(n) {
    this.push(this.fl & 0xffff, 2);
    this.push(this.s[CS], 2);
    this.push(this.ip, 2);
    this.fl &= ~(IF | TF);
    const a = n * 4;
    this.ip = this.mem[a] | (this.mem[a + 1] << 8);
    this.s[CS] = this.mem[a + 2] | (this.mem[a + 3] << 8);
  }

  iret(sz) {
    this.ip = this.pop(sz) & 0xffff;
    this.s[CS] = this.pop(sz) & 0xffff;
    const f = this.pop(sz);
    this.fl = (sz === 2 ? (this.fl & 0xffff0000) | (f & 0xffff) : f) | 2;
  }

  rel8() { const d = (this.fetch8() << 24) >> 24; return d; }

  /* ------------------------------------------------------------ one instruction */

  step() {
    if (this.s[CS] === BIOS_SEG && this.ip >= BIOS_BASE) {
      // default interrupt handler stub: run the host-side handler, then IRET
      const n = this.ip - BIOS_BASE;
      this.icount++;
      if (this.hooks.hle(this, n) === false) return; // blocked (waiting for input) - retry later
      this.iret(2);
      return;
    }
    this.exec();
  }

  exec() {
    const startIp = this.ip;
    this.icount++;
    this.segOv = -1;
    this.a32 = false;
    let osz = 2, rep = 0, op;
    for (let n = 0; ; n++) {
      op = this.fetch8();
      if (op === 0x66) osz = 4;
      else if (op === 0x67) this.a32 = true;
      else if (op === 0xf3) rep = 1;
      else if (op === 0xf2) rep = 2;
      else if (op === 0xf0) { /* lock: ignored */ }
      else if (op === 0x26) this.segOv = ES;
      else if (op === 0x2e) this.segOv = CS;
      else if (op === 0x36) this.segOv = SS;
      else if (op === 0x3e) this.segOv = DS;
      else if (op === 0x64) this.segOv = FS;
      else if (op === 0x65) this.segOv = GS;
      else break;
      if (n > 14) { this.fault('Too many instruction prefixes'); return; }
    }

    // ALU block 00..3F
    if (op < 0x40 && (op & 7) < 6) {
      const aop = op >> 3, k = op & 7;
      const sz = (k & 1) ? osz : 1;
      if (k < 4) {
        this.modrm();
        if (k < 2) {
          const r = this.alu(aop, this.readRM(sz), this.getReg(this.regf, sz), sz);
          if (aop !== 7) this.writeRM(sz, r);
        } else {
          const r = this.alu(aop, this.getReg(this.regf, sz), this.readRM(sz), sz);
          if (aop !== 7) this.setReg(this.regf, sz, r);
        }
      } else {
        const imm = this.fetchImm(sz);
        const r = this.alu(aop, this.getReg(0, sz), imm, sz);
        if (aop !== 7) this.setReg(0, sz, r);
      }
      return;
    }

    switch (op) {
      case 0x06: this.push(this.s[ES], osz); return;
      case 0x07: this.s[ES] = this.pop(osz); return;
      case 0x0e: this.push(this.s[CS], osz); return;
      case 0x16: this.push(this.s[SS], osz); return;
      case 0x17: this.s[SS] = this.pop(osz); return;
      case 0x1e: this.push(this.s[DS], osz); return;
      case 0x1f: this.s[DS] = this.pop(osz); return;
      case 0x0f: this.exec0f(osz); return;

      case 0x27: case 0x2f: { // daa, das
        const oldAl = this.r[0] & 0xff, oldCf = this.fl & CF;
        let al = oldAl, cf = 0, af = 0;
        if ((al & 0x0f) > 9 || (this.fl & AF)) {
          if (op === 0x27) { cf = oldCf || al + 6 > 0xff ? 1 : 0; al = (al + 6) & 0xff; } else { cf = oldCf || al < 6 ? 1 : 0; al = (al - 6) & 0xff; }
          af = 1;
        }
        if (oldAl > 0x99 || oldCf) { al = (op === 0x27 ? al + 0x60 : al - 0x60) & 0xff; cf = 1; }
        let f = this.fl & ~(CF | AF | ZF | SF | PF | OF);
        f = this.setSZP(al, 1, f);
        if (cf) f |= CF;
        if (af) f |= AF;
        this.fl = f; this.setReg(0, 1, al); return;
      }
      case 0x37: case 0x3f: { // aaa, aas
        let ax = this.r[0] & 0xffff, f = this.fl & ~(CF | AF);
        if ((ax & 0x0f) > 9 || (this.fl & AF)) {
          ax = op === 0x37 ? (ax + 0x106) & 0xffff : (ax - 0x106) & 0xffff;
          f |= CF | AF;
        }
        this.setReg(0, 2, ax & 0xff0f); this.fl = f; return;
      }

      case 0x40: case 0x41: case 0x42: case 0x43: case 0x44: case 0x45: case 0x46: case 0x47:
      case 0x48: case 0x49: case 0x4a: case 0x4b: case 0x4c: case 0x4d: case 0x4e: case 0x4f: {
        const n = op & 7;
        this.setReg(n, osz, this.incdec(this.getReg(n, osz), osz, op >= 0x48));
        return;
      }
      case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57:
        this.push(osz === 2 ? this.r[op & 7] & 0xffff : this.r[op & 7], osz); return;
      case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        const v = this.pop(osz);
        this.setReg(op & 7, osz, v); return;
      }
      case 0x60: { // pusha
        const sp0 = this.r[4];
        for (let i = 0; i < 8; i++) this.push(i === 4 ? (osz === 2 ? sp0 & 0xffff : sp0) : (osz === 2 ? this.r[i] & 0xffff : this.r[i]), osz);
        return;
      }
      case 0x61: // popa
        for (let i = 7; i >= 0; i--) { const v = this.pop(osz); if (i !== 4) this.setReg(i, osz, v); }
        return;
      case 0x68: this.push(this.fetchImm(osz), osz); return;
      case 0x6a: this.push(osz === 2 ? ((this.fetch8() << 24) >> 24) & 0xffff : ((this.fetch8() << 24) >> 24) >>> 0, osz); return;
      case 0x69: case 0x6b: {
        this.modrm();
        const a = sx(this.readRM(osz), osz);
        const imm = op === 0x69 ? sx(this.fetchImm(osz), osz) : (this.fetch8() << 24) >> 24;
        this.setReg(this.regf, osz, this.imul2(a, imm, osz));
        return;
      }
      case 0x6c: case 0x6d: case 0x6e: case 0x6f: case 0xa4: case 0xa5: case 0xa6: case 0xa7:
      case 0xaa: case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf:
        this.stringOp(op, (op & 1) ? osz : 1, rep); return;

      case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: case 0x77:
      case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
        const d = this.rel8();
        if (this.cond(op & 15)) this.ip = (this.ip + d) & 0xffff;
        return;
      }
      case 0x80: case 0x81: case 0x82: case 0x83: {
        const sz = (op & 1) ? osz : 1;
        this.modrm();
        const a = this.readRM(sz);
        let imm;
        if (op === 0x81) imm = this.fetchImm(sz);
        else if (op === 0x83) imm = (sx(this.fetch8(), 1) & MASK[sz]) >>> 0;
        else imm = this.fetch8();
        const r = this.alu(this.regf, a, imm, sz);
        if (this.regf !== 7) this.writeRM(sz, r);
        return;
      }
      case 0x84: case 0x85: {
        const sz = (op & 1) ? osz : 1;
        this.modrm();
        this.alu(4, this.readRM(sz), this.getReg(this.regf, sz), sz);
        return;
      }
      case 0x86: case 0x87: {
        const sz = (op & 1) ? osz : 1;
        this.modrm();
        const a = this.readRM(sz), b = this.getReg(this.regf, sz);
        this.writeRM(sz, b); this.setReg(this.regf, sz, a);
        return;
      }
      case 0x88: case 0x89: { const sz = (op & 1) ? osz : 1; this.modrm(); this.writeRM(sz, this.getReg(this.regf, sz)); return; }
      case 0x8a: case 0x8b: { const sz = (op & 1) ? osz : 1; this.modrm(); this.setReg(this.regf, sz, this.readRM(sz)); return; }
      case 0x8c: {
        this.modrm();
        if (this.regf > 5) { this.fault('Invalid segment register'); return; }
        if (this.mod === 3) this.setReg(this.rmf, osz, this.s[this.regf]); else this.ww(this.eaSeg, this.eaOff, this.s[this.regf]);
        return;
      }
      case 0x8d: {
        this.modrm();
        if (this.mod === 3) { this.fault('Invalid operand for lea'); return; }
        this.setReg(this.regf, osz, this.eaOff);
        return;
      }
      case 0x8e: {
        this.modrm();
        if (this.regf > 5 || this.regf === 1) { this.fault('Invalid segment register load'); return; }
        this.s[this.regf] = this.readRM(2);
        return;
      }
      case 0x8f: { this.modrm(); this.writeRM(osz, this.pop(osz)); return; }
      case 0x90: return;
      case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: {
        const n = op & 7, a = this.getReg(0, osz), b = this.getReg(n, osz);
        this.setReg(0, osz, b); this.setReg(n, osz, a); return;
      }
      case 0x98: if (osz === 2) this.setReg(0, 2, (this.r[0] << 24) >> 24); else this.r[0] = (this.r[0] << 16) >> 16; return;
      case 0x99: if (osz === 2) this.setReg(2, 2, (this.r[0] & 0x8000) ? 0xffff : 0); else this.r[2] = (this.r[0] & 0x80000000) ? 0xffffffff : 0; return;
      case 0x9a: { const off = this.fetchImm(2), seg = this.fetch16(); this.push(this.s[CS], 2); this.push(this.ip, 2); this.s[CS] = seg; this.ip = off; return; }
      case 0x9b: return;
      case 0x9c: this.push(osz === 2 ? this.fl & 0xffff : this.fl & 0x00fcffff, osz); return;
      case 0x9d: { const f = this.pop(osz); this.fl = (osz === 2 ? (this.fl & 0xffff0000) | (f & 0xffff) : f) | 2; return; }
      case 0x9e: this.fl = (this.fl & ~0xd5) | ((this.r[0] >>> 8) & 0xd5) | 2; return;
      case 0x9f: this.setReg(4, 1, (this.fl & 0xd5) | 2); return;
      case 0xa0: case 0xa1: case 0xa2: case 0xa3: {
        const off = this.a32 ? this.fetch32() : this.fetch16();
        const seg = this.segOv >= 0 ? this.segOv : DS;
        const sz = (op & 1) ? osz : 1;
        if (op < 0xa2) this.setReg(0, sz, this.rdm(seg, off, sz)); else this.wrm(seg, off, sz, this.getReg(0, sz));
        return;
      }
      case 0xa8: case 0xa9: { const sz = (op & 1) ? osz : 1; this.alu(4, this.getReg(0, sz), this.fetchImm(sz), sz); return; }
      case 0xb0: case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6: case 0xb7:
        this.setReg(op & 7, 1, this.fetch8()); return;
      case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf:
        this.setReg(op & 7, osz, this.fetchImm(osz)); return;
      case 0xc0: case 0xc1: case 0xd0: case 0xd1: case 0xd2: case 0xd3: {
        const sz = (op & 1) ? osz : 1;
        this.modrm();
        const cnt = op < 0xd0 ? this.fetch8() : op < 0xd2 ? 1 : this.r[1] & 0xff;
        const v = this.readRM(sz);
        const r = this.shift(this.regf, v, cnt, sz);
        this.writeRM(sz, r);
        return;
      }
      case 0xc2: { const n = this.fetch16(); this.ip = this.pop(osz) & 0xffff; this.sp = this.sp + n; return; }
      case 0xc3: this.ip = this.pop(osz) & 0xffff; return;
      case 0xc4: case 0xc5: {
        this.modrm();
        if (this.mod === 3) { this.fault('Invalid operand for les/lds'); return; }
        const off = this.rdm(this.eaSeg, this.eaOff, osz);
        const seg = this.rw(this.eaSeg, this.eaOff + osz);
        this.setReg(this.regf, osz, off);
        this.s[op === 0xc4 ? ES : DS] = seg;
        return;
      }
      case 0xc6: case 0xc7: { const sz = (op & 1) ? osz : 1; this.modrm(); this.writeRM(sz, this.fetchImm(sz)); return; }
      case 0xc8: { // enter
        const size = this.fetch16(); const level = this.fetch8() & 31;
        this.push(this.r[5], osz);
        const frame = this.sp;
        if (level > 0) { let bp = this.r[5] & 0xffff; for (let i = 1; i < level; i++) { bp = (bp - osz) & 0xffff; this.push(this.rdm(SS, bp, osz), osz); } this.push(frame, osz); }
        this.setReg(5, osz, frame);
        this.sp = this.sp - size;
        return;
      }
      case 0xc9: this.sp = this.r[5] & 0xffff; this.setReg(5, osz, this.pop(osz)); return;
      case 0xca: { const n = this.fetch16(); this.ip = this.pop(osz) & 0xffff; this.s[CS] = this.pop(osz) & 0xffff; this.sp = this.sp + n; return; }
      case 0xcb: this.ip = this.pop(osz) & 0xffff; this.s[CS] = this.pop(osz) & 0xffff; return;
      case 0xcc: this.intr(3); this.breakHit = true; return;
      case 0xcd: this.intr(this.fetch8()); return;
      case 0xce: if (this.fl & OF) this.intr(4); return;
      case 0xcf: this.iret(osz); return;
      case 0xd4: { const b = this.fetch8(); if (b === 0) { this.intr(0); return; } const al = this.r[0] & 0xff; this.setReg(0, 2, (Math.floor(al / b) << 8) | (al % b)); this.fl = this.setSZP(this.r[0] & 0xff, 1, this.fl & ~(SF | ZF | PF)); return; }
      case 0xd5: { const b = this.fetch8(); const al = (((this.r[0] >>> 8) & 0xff) * b + (this.r[0] & 0xff)) & 0xff; this.setReg(0, 2, al); this.fl = this.setSZP(al, 1, this.fl & ~(SF | ZF | PF)); return; }
      case 0xd6: this.setReg(0, 1, (this.fl & CF) ? 0xff : 0); return;
      case 0xd7: this.setReg(0, 1, this.rb(this.segOv >= 0 ? this.segOv : DS, (this.a32 ? this.r[3] : this.r[3] & 0xffff) + (this.r[0] & 0xff))); return;
      case 0xe0: case 0xe1: case 0xe2: case 0xe3: {
        const d = this.rel8();
        let take;
        if (op === 0xe3) take = this.a32 ? this.r[1] === 0 : (this.r[1] & 0xffff) === 0;
        else {
          if (this.a32) { this.r[1] = (this.r[1] - 1) >>> 0; take = this.r[1] !== 0; }
          else { this.setReg(1, 2, this.r[1] - 1); take = (this.r[1] & 0xffff) !== 0; }
          if (op === 0xe1) take = take && !!(this.fl & ZF);
          else if (op === 0xe0) take = take && !(this.fl & ZF);
        }
        if (take) this.ip = (this.ip + d) & 0xffff;
        return;
      }
      case 0xe4: case 0xe5: { const p = this.fetch8(); const sz = op === 0xe4 ? 1 : osz; this.setReg(0, sz, this.hooks.portIn(p, sz)); return; }
      case 0xe6: case 0xe7: { const p = this.fetch8(); const sz = op === 0xe6 ? 1 : osz; this.hooks.portOut(p, sz, this.getReg(0, sz)); return; }
      case 0xec: case 0xed: { const sz = op === 0xec ? 1 : osz; this.setReg(0, sz, this.hooks.portIn(this.r[2] & 0xffff, sz)); return; }
      case 0xee: case 0xef: { const sz = op === 0xee ? 1 : osz; this.hooks.portOut(this.r[2] & 0xffff, sz, this.getReg(0, sz)); return; }
      case 0xe8: { const d = this.fetch16(); this.push(this.ip, osz); this.ip = (this.ip + d) & 0xffff; return; }
      case 0xe9: { const d = this.fetch16(); this.ip = (this.ip + d) & 0xffff; return; }
      case 0xea: { const off = this.fetch16(), seg = this.fetch16(); this.ip = off; this.s[CS] = seg; return; }
      case 0xeb: { const d = this.rel8(); this.ip = (this.ip + d) & 0xffff; return; }
      case 0xf4: this.halted = true; return;
      case 0xf5: this.fl ^= CF; return;
      case 0xf6: case 0xf7: this.group3(op & 1 ? osz : 1); return;
      case 0xf8: this.fl &= ~CF; return;
      case 0xf9: this.fl |= CF; return;
      case 0xfa: this.fl &= ~IF; return;
      case 0xfb: this.fl |= IF; return;
      case 0xfc: this.fl &= ~DF; return;
      case 0xfd: this.fl |= DF; return;
      case 0xfe: {
        this.modrm();
        if (this.regf > 1) { this.fault('Invalid opcode FE /' + this.regf); return; }
        this.writeRM(1, this.incdec(this.readRM(1), 1, this.regf === 1));
        return;
      }
      case 0xff: this.groupFF(osz, startIp); return;
      default:
        if (op >= 0xd8 && op <= 0xdf) { this.fault('FPU instructions are not supported'); return; }
        this.fault(`Invalid or unsupported opcode ${op.toString(16).toUpperCase().padStart(2, '0')}`);
    }
  }

  group3(sz) {
    this.modrm();
    const mask = MASK[sz];
    const v = this.readRM(sz);
    switch (this.regf) {
      case 0: case 1: this.alu(4, v, this.fetchImm(sz), sz); return;
      case 2: this.writeRM(sz, (~v & mask) >>> 0); return;
      case 3: { const r = this.alu(5, 0, v, sz); this.writeRM(sz, r); return; }
      case 4: case 5: {
        const signed = this.regf === 5;
        const a = signed ? sx(this.getReg(0, sz), sz) : this.getReg(0, sz);
        const b = signed ? sx(v, sz) : v;
        let lo, hi, over;
        if (sz < 4) {
          const p = a * b;
          const bits = sz * 8;
          lo = p & mask; hi = Math.floor(p / 2 ** bits) & mask;
          over = signed ? p !== sx(lo, sz) : hi !== 0;
        } else {
          const p = BigInt(a) * BigInt(b);
          lo = Number(BigInt.asUintN(32, p)); hi = Number(BigInt.asUintN(32, p >> 32n));
          over = signed ? p !== BigInt(lo | 0) : hi !== 0;
        }
        if (sz === 1) this.setReg(0, 2, (hi << 8) | lo);
        else { this.setReg(0, sz, lo); this.setReg(2, sz, hi); }
        this.fl = (this.fl & ~(CF | OF)) | (over ? CF | OF : 0);
        return;
      }
      default: { // div / idiv
        const signed = this.regf === 7;
        if (v === 0) { this.divideFault(); return; }
        let q, r;
        if (sz === 1) {
          const n = signed ? sx(this.r[0] & 0xffff, 2) : this.r[0] & 0xffff;
          const d = signed ? sx(v, 1) : v;
          q = Math.trunc(n / d); r = n % d;
          if (signed ? (q > 127 || q < -128) : q > 255) { this.divideFault(); return; }
          this.setReg(0, 2, ((r & 0xff) << 8) | (q & 0xff));
        } else if (sz === 2) {
          const nu = ((this.r[2] & 0xffff) * 65536 + (this.r[0] & 0xffff));
          const n = signed ? (nu | 0) : nu;
          const d = signed ? sx(v, 2) : v;
          q = Math.trunc(n / d); r = n % d;
          if (signed ? (q > 32767 || q < -32768) : q > 65535) { this.divideFault(); return; }
          this.setReg(0, 2, q); this.setReg(2, 2, r);
        } else {
          const nu = (BigInt(this.r[2]) << 32n) | BigInt(this.r[0]);
          const n = signed ? BigInt.asIntN(64, nu) : nu;
          const d = signed ? BigInt(v | 0) : BigInt(v);
          const qq = n / d, rr = n % d;
          if (signed ? (qq > 2147483647n || qq < -2147483648n) : qq > 0xffffffffn) { this.divideFault(); return; }
          this.r[0] = Number(BigInt.asUintN(32, qq)); this.r[2] = Number(BigInt.asUintN(32, rr));
        }
      }
    }
  }

  divideFault() {
    // the faulting instruction's start is not tracked precisely; the stacked IP is the next instruction
    this.intr(0);
  }

  imul2(a, b, sz) {
    const bits = sz * 8;
    let lo, over;
    if (sz < 4) {
      const p = a * b;
      lo = p & MASK[sz];
      over = p !== sx(lo, sz);
    } else {
      const p = BigInt(a) * BigInt(b);
      lo = Number(BigInt.asUintN(32, p));
      over = p !== BigInt(lo | 0);
    }
    void bits;
    this.fl = (this.fl & ~(CF | OF)) | (over ? CF | OF : 0);
    return lo >>> 0;
  }

  groupFF(osz) {
    this.modrm();
    switch (this.regf) {
      case 0: case 1: this.writeRM(osz, this.incdec(this.readRM(osz), osz, this.regf === 1)); return;
      case 2: { const t = this.readRM(osz) & 0xffff; this.push(this.ip, osz); this.ip = t; return; }
      case 3: case 5: {
        if (this.mod === 3) { this.fault('Invalid far indirect operand'); return; }
        const off = this.rdm(this.eaSeg, this.eaOff, osz) & 0xffff;
        const seg = this.rw(this.eaSeg, this.eaOff + osz);
        if (this.regf === 3) { this.push(this.s[CS], osz); this.push(this.ip, osz); }
        this.s[CS] = seg; this.ip = off; return;
      }
      case 4: this.ip = this.readRM(osz) & 0xffff; return;
      case 6: { const v = this.readRM(osz); this.push(v, osz); return; }
      default: this.fault('Invalid opcode FF /7');
    }
  }

  stringOp(op, sz, rep) {
    const a32 = this.a32;
    const delta = (this.fl & DF) ? -sz : sz;
    const srcSeg = this.segOv >= 0 ? this.segOv : DS;
    const kind = op < 0x70 ? (op === 0x6c || op === 0x6d ? 'ins' : 'outs') : { 0xa4: 'movs', 0xa6: 'cmps', 0xaa: 'stos', 0xac: 'lods', 0xae: 'scas' }[op & 0xfe];
    const getCx = () => (a32 ? this.r[1] : this.r[1] & 0xffff);
    const setCx = (v) => { if (a32) this.r[1] = v >>> 0; else this.setReg(1, 2, v); };
    const si = () => (a32 ? this.r[6] : this.r[6] & 0xffff);
    const di = () => (a32 ? this.r[7] : this.r[7] & 0xffff);
    const adv = (n, d) => { if (a32) this.r[n] = (this.r[n] + d) >>> 0; else this.setReg(n, 2, this.r[n] + d); };
    for (;;) {
      if (rep && getCx() === 0) return;
      switch (kind) {
        case 'movs': this.wrm(ES, di(), sz, this.rdm(srcSeg, si(), sz)); adv(6, delta); adv(7, delta); break;
        case 'stos': this.wrm(ES, di(), sz, this.getReg(0, sz)); adv(7, delta); break;
        case 'lods': this.setReg(0, sz, this.rdm(srcSeg, si(), sz)); adv(6, delta); break;
        case 'cmps': { const a = this.rdm(srcSeg, si(), sz), b = this.rdm(ES, di(), sz); this.alu(7, a, b, sz); adv(6, delta); adv(7, delta); break; }
        case 'scas': { const b = this.rdm(ES, di(), sz); this.alu(7, this.getReg(0, sz), b, sz); adv(7, delta); break; }
        case 'ins': this.wrm(ES, di(), sz, this.hooks.portIn(this.r[2] & 0xffff, sz)); adv(7, delta); break;
        default: this.hooks.portOut(this.r[2] & 0xffff, sz, this.rdm(srcSeg, si(), sz)); adv(6, delta); break;
      }
      if (!rep) return;
      setCx(getCx() - 1);
      this.icount++;
      if ((kind === 'cmps' || kind === 'scas') && ((rep === 1 && !(this.fl & ZF)) || (rep === 2 && (this.fl & ZF)))) return;
    }
  }

  exec0f(osz) {
    const op = this.fetch8();
    if (op >= 0x80 && op <= 0x8f) { const d = (this.fetch16() << 16) >> 16; if (this.cond(op & 15)) this.ip = (this.ip + d) & 0xffff; return; }
    if (op >= 0x90 && op <= 0x9f) { this.modrm(); this.writeRM(1, this.cond(op & 15) ? 1 : 0); return; }
    if (op >= 0x40 && op <= 0x4f) { this.modrm(); const v = this.readRM(osz); if (this.cond(op & 15)) this.setReg(this.regf, osz, v); return; }
    if (op >= 0xc8 && op <= 0xcf) {
      const n = op & 7;
      const v = this.r[n];
      if (osz === 4) this.r[n] = (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0;
      else this.setReg(n, 2, 0); // bswap r16 is undefined; real CPUs zero the low word
      return;
    }
    switch (op) {
      case 0xa0: this.push(this.s[FS], osz); return;
      case 0xa1: this.s[FS] = this.pop(osz); return;
      case 0xa8: this.push(this.s[GS], osz); return;
      case 0xa9: this.s[GS] = this.pop(osz); return;
      case 0xaf: { this.modrm(); const a = sx(this.getReg(this.regf, osz), osz), b = sx(this.readRM(osz), osz); this.setReg(this.regf, osz, this.imul2(a, b, osz)); return; }
      case 0xb6: case 0xb7: case 0xbe: case 0xbf: {
        this.modrm();
        const ssz = (op & 1) ? 2 : 1;
        let v = this.readRM(ssz);
        if (op >= 0xbe) v = sx(v, ssz) & MASK[osz];
        this.setReg(this.regf, osz, v >>> 0);
        return;
      }
      case 0xb2: case 0xb4: case 0xb5: {
        this.modrm();
        if (this.mod === 3) { this.fault('Invalid operand'); return; }
        const off = this.rdm(this.eaSeg, this.eaOff, osz);
        const seg = this.rw(this.eaSeg, this.eaOff + osz);
        this.setReg(this.regf, osz, off);
        this.s[op === 0xb2 ? SS : op === 0xb4 ? FS : GS] = seg;
        return;
      }
      case 0xa3: case 0xab: case 0xb3: case 0xbb: case 0xba: {
        this.modrm();
        let kind, bit;
        if (op === 0xba) { kind = this.regf - 4; if (kind < 0) { this.fault('Invalid opcode 0F BA'); return; } bit = this.fetch8() & (osz * 8 - 1); }
        else { kind = { 0xa3: 0, 0xab: 1, 0xb3: 2, 0xbb: 3 }[op]; bit = this.getReg(this.regf, osz); }
        let v;
        if (this.mod === 3) { bit &= osz * 8 - 1; v = this.getReg(this.rmf, osz); }
        else {
          // bit offset can address memory beyond the operand
          const sbit = osz === 2 ? sx(bit, 2) : bit | 0;
          const byteOff = this.eaOff + (osz === 2 ? 2 : 4) * Math.floor(sbit / (osz * 8));
          this.eaOff = byteOff & 0xffff;
          bit = ((sbit % (osz * 8)) + osz * 8) % (osz * 8);
          v = this.rdm(this.eaSeg, this.eaOff, osz);
        }
        const old = (v >>> bit) & 1;
        this.fl = (this.fl & ~CF) | (old ? CF : 0);
        if (kind > 0) {
          const m = (1 << bit) >>> 0;
          v = kind === 1 ? (v | m) >>> 0 : kind === 2 ? (v & ~m) >>> 0 : (v ^ m) >>> 0;
          this.writeRM(osz, v);
        }
        return;
      }
      case 0xbc: case 0xbd: {
        this.modrm();
        const v = this.readRM(osz);
        if (v === 0) { this.fl |= ZF; return; }
        this.fl &= ~ZF;
        let n;
        if (op === 0xbc) { n = 0; while (!((v >>> n) & 1)) n++; } else { n = osz * 8 - 1; while (!((v >>> n) & 1)) n--; }
        this.setReg(this.regf, osz, n);
        return;
      }
      case 0xa4: case 0xa5: case 0xac: case 0xad: {
        this.modrm();
        const cnt = ((op & 1) ? this.r[1] & 0xff : this.fetch8()) & 31;
        if (cnt === 0) return;
        const bits = osz * 8;
        const dst = this.readRM(osz), src = this.getReg(this.regf, osz);
        let r, cf;
        if (op < 0xa8) { // shld
          const wide = BigInt(dst) << BigInt(bits) | BigInt(src);
          const sh = wide << BigInt(cnt);
          r = Number(BigInt.asUintN(bits, sh >> BigInt(bits)));
          cf = Number((wide >> BigInt(2 * bits - cnt)) & 1n);
          if (cnt > bits) cf = 0;
        } else { // shrd
          const wide = (BigInt(src) << BigInt(bits)) | BigInt(dst);
          r = Number(BigInt.asUintN(bits, wide >> BigInt(cnt)));
          cf = Number((wide >> BigInt(cnt - 1)) & 1n);
        }
        let f = this.fl & ~(CF | PF | ZF | SF | OF | AF);
        f = this.setSZP(r >>> 0, osz, f);
        if (cf) f |= CF;
        if (((r ^ dst) & SIGN[osz]) !== 0) f |= OF;
        this.fl = f;
        this.writeRM(osz, r >>> 0);
        return;
      }
      case 0x31: { const t = this.icount; this.r[0] = t >>> 0; this.r[2] = Math.floor(t / 4294967296) >>> 0; return; }
      default: this.fault(`Invalid or unsupported opcode 0F ${op.toString(16).toUpperCase().padStart(2, '0')}`);
    }
  }
}

export const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');
