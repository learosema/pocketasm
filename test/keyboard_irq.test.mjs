// Key events while interrupts are off (CLI): the interrupt controller holds IRQ 1 until STI. Dune II's setup waits for
// a key with interrupts on for one instruction of its loop.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers.mjs';
import { Machine } from '../js/core/machine.js';

function load(src, { jit = true, ipf = 100000 } = {}) {
  const r = ok(src), m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = jit;
  m.ipf = ipf;
  const at = (name) => ((m.cpu.s[1] << 4) + r.symbols.get(name).v) & 0xfffff;
  return { m, at };
}
const tap = (m, run) => { m.key('Digit2', '2', true); m.run(run); m.key('Digit2', '2', false); m.run(run); };

// its own INT 9 handler counts the bytes; the loop has interrupts off but for the JMP after STI
const WAITER = `org 100h
        mov ax, 2509h
        mov dx, handler
        int 21h
wait1:  cli
        cmp byte [keys], 2
        jae done
        sti
        jmp wait1
done:   sti
        mov ax, 4c00h
        int 21h
handler:
        push ax
        in al, 60h
        mov [last], al
        inc byte [keys]
        mov al, 20h
        out 20h, al
        pop ax
        iret
keys db 0
last db 0`;

describe('keys while interrupts are off', () => {
  for (const jit of [false, true]) {
    // (the loop's length divides the event slice at some speeds: several are tried)
    for (const ipf of [20000, 300000, 1000000]) {
      it(`a tap reaches a handler behind STI, JMP, CLI (${jit ? 'compiled' : 'interpreted'}, ${ipf})`, () => {
        for (let at = 0; at < 8; at++) {
          const { m, at: addr } = load(WAITER, { jit, ipf });
          m.run(10000 + at);
          tap(m, 30000);
          assert.ok(m.exited, `not seen: ${m.mem[addr('keys')]} bytes, the tap ${at} instructions on`);
          assert.equal(m.mem[addr('last')], 0x83, 'the release code came last');
        }
      });
    }
  }
  it('a program that polls port 60h with interrupts off sees the press and the release', () => {
    const { m, at } = load(`org 100h
        cli
.a:     in al, 60h
        cmp al, 3
        jne .a
        mov byte [seen], 1
.b:     in al, 60h
        cmp al, 83h
        jne .b
        mov byte [seen], 2
        mov ax, 4c00h
        int 21h
seen db 0`);
    m.run(10000);
    tap(m, 30000);
    assert.equal(m.mem[at('seen')], 2);
  });
  it('and one that asks port 64h first', () => {
    const { m, at } = load(`org 100h
        cli
.a:     in al, 64h
        test al, 1
        jz .a
        in al, 60h
        mov [seen], al
        mov ax, 4c00h
        int 21h
seen db 0`);
    m.run(10000);
    m.key('Digit2', '2', true);
    m.run(30000);
    assert.equal(m.mem[at('seen')], 3);
  });
});
