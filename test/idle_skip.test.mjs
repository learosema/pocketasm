// Idle skipping (Machine::skipIdle): loops that only wait are skipped. Every program runs with and without it, for the same
// number of instructions: the machines must end in exactly the same state. `idled` says how much was skipped.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';

function state(m) {
  let digest = 0;
  for (let i = 0; i < 0x100000; i++) digest = (Math.imul(digest, 31) + m.mem[i]) | 0;
  return { r: [...m.cpu.r].map((v) => v.toString(16)), s: [...m.cpu.s], ip: m.cpu.ip, fl: m.cpu.fl.toString(16), icount: m.cpu.icount, pit: m.x.pa_pit_now(), error: m.cpu.error, digest };
}

/** Runs `src` in slices, compares after each one, and returns the share that was skipped. host(m, i): input before slice i. */
function share(src, { slices = 40, slice = 15000, ipf = 60000, jit = false, host = null } = {}) {
  const r = assemble('org 100h\n' + src, { syntax: 'nasm' });
  assert.deepEqual(r.errors, []);
  const [off, on] = [false, true].map((skip) => { const m = new Machine(); m.load(r.bytes, r.org); m.ipf = ipf; m.idleSkip = skip; m.jitEnabled = jit; return m; });
  for (let i = 0; i < slices; i++) {
    for (const m of [off, on]) { host?.(m, i); m.run(slice); }
    assert.deepEqual(state(on), state(off), `slice ${i}`);
  }
  assert.equal(off.idled, 0);
  return on.idled / on.cpu.icount;
}

// each round counts in memory, so a round too many or too few shows
const RETRACE = `mov dx, 3DAh
frame: in al, dx
  test al, 8
  jnz frame
w: in al, dx
  test al, 8
  jz w
  inc word [n]
  jmp frame
n dw 0`;
const KEYS = `again: mov ah, 1
  int 16h
  jz again
  xor ax, ax
  int 16h
  add [n], ax
  jmp again
n dw 0`;

describe('Idle skipping', () => {
  for (const jit of [false, true]) describe(jit ? 'with the JIT' : 'with the interpreter', () => {
    const waits = (name, src, least, opts = {}) => it(name, () => { const s = share(src, { jit, ...opts }); assert.ok(s > least, `skipped ${(s * 100).toFixed(1)} %`); });
    waits('the vertical retrace', RETRACE, 0.6); // (at low speeds, finding out is a bigger share)
    waits('the vertical retrace, at a high speed', RETRACE, 0.95, { ipf: 600000, slice: 150000 });
    waits('the timer: the BIOS tick counter in memory', `push 40h
  pop es
next: mov ax, [es:6Ch]
w: cmp ax, [es:6Ch]
  je w
  inc word [n]
  jmp next
n dw 0`, 0.8, { ipf: 100000, slice: 25000 });
    waits('the timer: INT 1Ah', `next: mov ah, 0
  int 1Ah
  mov bx, dx
w: mov ah, 0
  int 1Ah
  cmp dx, bx
  je w
  inc word [n]
  jmp next
n dw 0`, 0.8, { ipf: 100000, slice: 25000 });
    waits('a flag that the program\'s own timer interrupt sets', `cli
  mov word [20h], tick
  mov [22h], cs
  push cs
  pop ds
  mov al, 36h
  out 43h, al
  mov al, 0
  out 40h, al
  mov al, 40h
  out 40h, al
  sti
w: cmp byte [flag], 0
  je w
  mov byte [flag], 0
  inc word [n]
  jmp w
tick: push ax
  mov byte [cs:flag], 1
  mov al, 20h
  out 20h, al
  pop ax
  iret
flag db 0
n dw 0`.replace('mov word [20h]', 'xor ax, ax\n  mov ds, ax\n  mov word [20h]'), 0.8, { ipf: 300000, slice: 75000 });
    waits('a key, with INT 16h/01h (a loop that writes to the stack)', KEYS, 0.8, { host: (m, i) => { if (i % 7 === 3) { m.keyRaw(0x1e, 97 + i, true); m.keyRaw(0x1e, 97 + i, false); } } });
    waits('a key, with a subroutine that also waits for the retrace', `next: call wait
  mov ah, 0Bh
  int 21h
  inc word [n]
  jmp next
wait: push ax
  push dx
  mov dx, 3DAh
a: in al, dx
  and al, 8
  jnz a
b: in al, dx
  and al, 8
  jz b
  pop dx
  pop ax
  ret
n dw 0`, 0.7, { ipf: 300000, slice: 75000 });
    const works = (name, src, opts = {}) => it(name + ': nothing to skip, the same result', () => assert.equal(share(src, { jit, ...opts }), 0));
    works('a loop that counts', 'w: add ax, 1\n  adc dx, 0\n  jmp w');
    works('a loop that counts in memory', 'w: add word [n], 1\n  jmp w\nn dw 0, 0');
    works('two values in turn', 'w: xor byte [n], 1\n  in al, 40h\n  jmp w\nn dw 0');
    works('the time stamp counter', 'w: rdtsc\n  jmp w');
    works('the timer chip', 'w: in al, 40h\n  jmp w');
    works('reading the palette', 'mov dx, 3C9h\nw: in al, dx\n  jmp w');
    works('the trap flag, switched on again and again (INT 1 counts every instruction)', `xor ax, ax
  mov ds, ax
  mov word [4], trap
  mov [6], cs
  push cs
  pop ds
w: pushf
  pop ax
  or ax, 100h
  push ax
  popf
  nop
  nop
  pushf
  pop ax
  and ax, 0FEFFh
  push ax
  popf
  jmp w
trap: inc word [cs:n]
  iret
n dw 0`);
    it('counts rounds while it waits', () => share(`mov dx, 3DAh
w: inc dword [n]
  in al, dx
  test al, 8
  jz w
  jmp w
n dd 0`, { jit }));
    it('the display enable bit, which changes every 16 instructions, in loops of all lengths', () => {
      for (let n = 0; n < 34; n++) share(`mov dx, 3DAh\nw: in al, dx\n${'  nop\n'.repeat(n)}  test al, 8\n  jz w\nv: in al, dx\n${'  nop\n'.repeat(n)}  test al, 8\n  jnz v\n  inc word [n]\n  jmp w\nn dw 0`, { jit, slices: 5, slice: 40001, ipf: 90000 });
    });
  });

  it('stops at a breakpoint in a loop that waits', () => {
    const r = assemble('org 100h\nmov dx, 3DAh\nw: in al, dx\n  test al, 8\n  jz w\n  nop\n  ret', { syntax: 'nasm' });
    const m = new Machine(); m.load(r.bytes, r.org); m.ipf = 300000;
    m.run(50000);
    assert.ok(m.idled > 30000);
    const at = (m.x.pa_get_load_seg() << 4) + 0x103;
    m.breakpoints.add(at);
    assert.equal(m.run(1000), 'breakpoint');
    assert.equal(m.cpu.linIP(), at);
  });
});
