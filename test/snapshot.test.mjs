// Saved states (Machine.saveState / loadState): the whole machine, so a restored program continues exactly as it would have.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine, coreId } from '../js/core/machine.js';
import { Drive } from '../js/core/dosfs.js';
import { ok } from './helpers.mjs';

// opens DATA.TXT, then loops: reads one byte from it, writes it to the screen and standard output, counts in [count],
// and plays with the PIT, so the state is spread over RAM, video memory, DOS handles, the timer and the output
const SRC = `org 100h
  mov ax, 3D00h
  mov dx, fname
  int 21h
  mov bx, ax
  push 0B800h
  pop es
  xor di, di
.l:
  mov ah, 3Fh
  mov cx, 1
  mov dx, buf
  int 21h
  test ax, ax
  jz .done
  mov al, [buf]
  stosb
  inc di
  mov dl, al
  mov ah, 2
  int 21h
  inc word [count]
  mov cx, 200
.w: loop .w
  jmp .l
.done:
  mov ax, 4C00h
  int 21h
fname db 'DATA.TXT', 0
buf db 0
count dw 0
`;

function machine() {
  const m = new Machine();
  const d = new Drive();
  d.put('DATA.TXT', new TextEncoder().encode('The quick brown fox jumps over the lazy dog. 0123456789'));
  m.dos.mount('C', d);
  const r = ok(SRC);
  m.load(r.bytes, r.org);
  return m;
}
const regs = (m) => [...m.cpu.r, ...m.cpu.s, m.cpu.ip, m.cpu.fl, m.cpu.icount];

describe('saved states', () => {
  it('a restored machine continues exactly like the original (registers, memory, open files, output, the timer)', () => {
    const a = machine();
    a.run(3000);
    const st = a.saveState();
    assert.equal(st.coreId, coreId);
    const at = { regs: regs(a), out: a.output };
    a.run(5000);
    const after = { regs: regs(a), mem: a.mem.slice(), out: a.output, ticks: a.pitTime };
    // the same machine, back to the state
    a.loadState(st);
    assert.deepEqual(regs(a), at.regs);
    assert.equal(a.output, at.out);
    a.run(5000);
    assert.deepEqual(regs(a), after.regs, 'same registers after the same instructions');
    assert.deepEqual(a.mem, after.mem, 'same memory');
    assert.equal(a.output, after.out, 'same output (the file was read on from the same position)');
    assert.equal(a.pitTime, after.ticks);
    // a fresh machine (another instance, as after reopening the app) with the drive in place
    const b = machine();
    b.loadState(st);
    b.run(5000);
    assert.deepEqual(regs(b), after.regs);
    assert.equal(b.output, after.out);
    for (let i = 0; i < 200 && b.run(100000) !== 'exit'; i++);
    assert.equal(b.output, 'The quick brown fox jumps over the lazy dog. 0123456789', 'and runs to its end');
  });

  it('keeps the host settings (speed, breakpoints) and refuses a state of another core build', () => {
    const a = machine();
    a.run(1000);
    const st = a.saveState();
    a.ipf = 12345;
    a.breakpoints.add(0x10110);
    a.loadState(st);
    assert.equal(a.ipf, 12345);
    assert.ok(a.breakpoints.has(0x10110));
    assert.throws(() => a.loadState({ ...st, coreId: 'other' }), /another version/);
  });
});
