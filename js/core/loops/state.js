// The CPU as a value (real mode), to start a helper machine where the real one is and to compare the two (#227).

const views = new WeakMap();

/** The FPU's places in the core's memory (see pa_jit_layout in core/src/api.cpp). */
function fpu(m) {
  let v = views.get(m);
  if (!v) {
    const buf = m.x.memory.buffer, l = new Uint32Array(buf, m.x.pa_jit_layout(), 30);
    v = {
      st: new BigUint64Array(buf, l[20], 8), cw: new Uint16Array(buf, l[21], 1), sw: new Uint16Array(buf, l[22], 1),
      tw: new Uint16Array(buf, l[23], 1), fop: new Uint16Array(buf, l[24], 1), fip: new Uint32Array(buf, l[25], 1),
      fdp: new Uint32Array(buf, l[26], 1), cr0: new Uint32Array(buf, l[28], 1), used: new Uint8Array(buf, l[29], 1),
      vgaPlanar: new Uint8Array(buf, l[10], 1),
    };
    views.set(m, v);
  }
  return v;
}

export function getState(m) {
  const f = fpu(m);
  return {
    r: Uint32Array.from(m.cpu.r), s: Uint16Array.from(m.cpu.s), ip: m.cpu.ip, fl: m.cpu.fl,
    st: BigUint64Array.from(f.st), cw: f.cw[0], sw: f.sw[0], tw: f.tw[0], fop: f.fop[0], fip: f.fip[0], fdp: f.fdp[0], used: f.used[0],
  };
}

export function setState(m, s) {
  const f = fpu(m);
  m.cpu.r.set(s.r);
  m.cpu.s.set(s.s);
  m.cpu.ip = s.ip;
  m.cpu.fl = s.fl;
  f.st.set(s.st);
  f.cw[0] = s.cw; f.sw[0] = s.sw; f.tw[0] = s.tw; f.fop[0] = s.fop; f.fip[0] = s.fip; f.fdp[0] = s.fdp; f.used[0] = s.used;
}

/** Plain real mode with a linear screen, no trap flag: what the helpers can stand in for. */
export const fits = (m) => !(fpu(m).cr0[0] & 1) && !fpu(m).vgaPlanar[0] && !(m.cpu.fl & 0x100);
