// Running a loop a range of iterations at a time (#227): however the ranges are cut, the machine does what it does in
// one go, and exactly the asked-for iterations run.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers.mjs';
import { Machine } from '../js/core/machine.js';

const N = 3000; // iterations of each test loop, counted in DI

/** A loop around `body` from `pixel:` to `after:`, N times, then HLT. */
const program = (body, { init = '', data = '', tail = '' } = {}) => `org 100h
        fninit
        ${init}
        xor di, di
pixel:  ${body}
        inc di
        cmp di, ${N}
        jb pixel
after:  cli
        hlt
${tail}
align 8
x dw 0
total dd 0
out: db 256 dup (0)
${data}`;

const PROGRAMS = {
  'integer code': program('mov ax, di\n imul ax, ax\n add word [total], ax\n mov bx, di\n and bx, 255\n mov byte [out + bx], al'),
  'the FPU, at the head too': program('fild word [x]\n fsqrt\n fistp word [x]\n add word [x], di\n mov bx, di\n and bx, 255\n mov al, byte [x]\n mov byte [out + bx], al'),
  // (an FPU stack overflow at the head: compiled code hands the head's first instruction to the interpreter)
  'a special case at the head': program('fld1\n mov ax, di\n test ax, 3\n jnz .a\n fstp st0\n.a: nop', { init: 'fld1\n fld1\n fld1' }),
  'a call, a loop inside and the stack': program('pusha\n mov cx, 5\n.a: add ax, cx\n loop .a\n call f\n popa', { tail: 'f: add word [total], ax\n ret' }),
  'timer interrupts': program('add word [total], di\n mov cx, 40\n.a: loop .a', { init: 'sti' }),
};

function make(src, jit, ipf) {
  const r = ok(src), m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = jit;
  if (ipf) m.ipf = ipf;
  return { m, at: (name) => r.symbols.get(name).v };
}
const state = (m) => {
  let digest = 0;
  for (let i = 0; i < 0x100000; i++) digest = (Math.imul(digest, 31) + m.mem[i]) | 0;
  return { r: [...m.cpu.r], s: [...m.cpu.s], ip: m.cpu.ip, fl: m.cpu.fl, icount: m.cpu.icount, digest };
};

describe('running a range of a loop', () => {
  for (const [name, src] of Object.entries(PROGRAMS)) {
    for (const jit of [false, true]) {
      it(`${name}, ${jit ? 'compiled' : 'interpreted'}`, () => {
        const ipf = name === 'timer interrupts' ? 2000 : 0;
        const one = make(src, jit, ipf);
        assert.equal(one.m.run(1e8), 'halt', one.m.cpu.error);

        const { m, at } = make(src, jit, ipf);
        const head = at('pixel'), exit = at('after');
        m.setLoop({ cs: m.cpu.s[1], head, exit });
        let res = m.run(1e8), done = 0, seed = 7;
        assert.equal(res, 'loop');
        assert.deepEqual([m.cpu.ip, m.cpu.r[7] & 0xffff], [head, 0], 'stopped before the first iteration');
        while (m.cpu.ip !== exit) {
          seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
          const n = 1 + (seed >>> 16) % 400;
          m.loopLeft = n;
          res = m.run(1e8);
          assert.equal(res, 'loop', m.cpu.error);
          done = Math.min(N, done + n);
          assert.equal(m.cpu.r[7] & 0xffff, done, `iterations after a range of ${n}`);
          assert.equal(m.cpu.ip, done === N ? exit : head);
        }
        // (the special case hands every round to the interpreter for a while)
        if (jit) assert.ok(m.jitStats().ran > (name === 'a special case at the head' ? 0 : m.cpu.icount / 2), `compiled: ${JSON.stringify(m.jitStats())}`);
        m.setLoop(null);
        assert.equal(m.run(1e8), 'halt');
        assert.deepEqual(state(m), state(one.m));
      });
    }
  }
  it('runs on as usual once the loop is taken away, and a loaded program has none', () => {
    const { m, at } = make(PROGRAMS['integer code'], true);
    m.setLoop({ cs: m.cpu.s[1], head: at('pixel'), exit: at('after') });
    assert.equal(m.run(1e8), 'loop');
    const r = ok(PROGRAMS['integer code']);
    m.load(r.bytes, r.org);
    assert.equal(m.run(1e8), 'halt');
  });
});
