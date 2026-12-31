// The raymarcher's pixel loop in slices (#227, experiment): what the page and its workers share. A machine runs the
// pixels [from, to) by setting EDI and the program's loop bound, and stops at DONE, where CLI, HLT replace two NOPs.
// That's plain code for the JIT; nothing is emulated differently. A real version would need the loop analysis and
// support in the core for any program; this one knows raymarch.asm.
import { assemble } from '../../../js/asm.js';
import { Machine } from '../../../js/core/machine.js';

export async function load(variant = '') {
  let source = await (await fetch(new URL('raymarch.asm', import.meta.url))).text();
  // 'dependent': every pixel also adds to a running total, so the pixels are no longer independent (to test the check)
  if (variant === 'dependent') {
    source = source.replace('mov     [es:bx], ax', 'mov     [es:bx], ax\n        add     [total], ax');
    source += '\ntotal dw 0\n';
  }
  const r = assemble(source);
  if (r.errors.length) throw new Error(`raymarch.asm: ${r.errors[0].msg}`);
  const m = new Machine();
  m.load(r.bytes, r.org);
  m.ipf = 1e9;
  m.jitEnabled = true;
  const base = m.cpu.s[1] << 4, at = (name) => base + r.symbols.get(name).v;
  const limit = at('limit'), head = r.symbols.get('pixel').v, done = r.symbols.get('done').v;
  const view = new DataView(m.mem.buffer, m.mem.byteOffset);
  m.mem.set([0xfa, 0xf4], base + done); // cli, hlt
  const run = () => {
    const res = m.run(1e9);
    if (res !== 'halt') throw new Error(`expected the stop after the loop, got ${res} ${m.cpu.error ?? ''}`);
    m.cpu.halted = false;
    m.cpu.fl |= 0x200;
  };
  return {
    m, limit,
    /** the sabotaged variant's running total, if there is one */
    total: () => (r.symbols.has('total') ? view.getUint16(at('total'), true) : null),
    /** Runs the pixels [from, to) of the frame: from anywhere the registers are the loop's. */
    pixels(from, to) {
      view.setUint32(limit, to, true);
      m.cpu.r[7] = from;
      m.cpu.ip = head;
      run();
    },
    /** To the next frame: its setup and pixel 0. */
    next() {
      view.setUint32(limit, 1, true);
      m.cpu.ip = done + 2;
      run();
    },
    /** From the program's start to the first frame's pixel 0. */
    start() { view.setUint32(limit, 1, true); run(); },
  };
}
