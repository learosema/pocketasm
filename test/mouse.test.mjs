// The INT 33h mouse driver: reset/detect, position and buttons (moved by the host like the UI does), ranges,
// mickeys, the graphics cursor, and event handlers (0Ch) that run like an interrupt.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok } from './helpers.mjs';

function load(src) {
  const r = ok(src);
  const m = new Machine();
  m.load(r.bytes, r.org);
  const at = (name) => (m.loadSeg << 4) + r.symbols.get(name).v;
  const word = (name, i = 0) => m.mem[at(name) + 2 * i] | (m.mem[at(name) + 2 * i + 1] << 8);
  return { m, word };
}

describe('INT 33h mouse driver', () => {
  it('counts as used once a program reads the mouse, also without a reset; asking for the version is not using it', () => {
    const used = (ax) => { const { m } = load(`org 100h\n  mov ax, ${ax}\n  int 33h\n  int3\n  ret`); m.run(100); return m.mouse.installed; };
    for (const ax of [0, 1, 3, 5, 6, 0x0b, 0x0c, 0x21]) assert.equal(used(ax), true, `AX = ${ax}`);
    for (const ax of [2, 0x15, 0x24]) assert.equal(used(ax), false, `AX = ${ax}`);
  });

  it('can be left out: the vector is a plain IRET and a reset finds nothing, also after autoexec programs', () => {
    const r = ok('org 100h\n  mov ax, 3533h\n  int 21h\n  mov al, [es:bx]\n  xor cx, cx\n  mov ds, cx\n  mov [4F0h], al\n  xor ax, ax\n  int 33h\n  mov [4F1h], ax\n  ret');
    const other = ok('org 100h\n  ret').bytes;
    for (const autoexec of [[], [{ bytes: other, path: 'C:\\A.COM' }]]) {
      const m = new Machine();
      m.load(r.bytes, r.org, { mouse: false, autoexec });
      m.mem.fill(0xee, 0x4f0, 0x4f3);
      assert.equal(m.run(10000), 'exit');
      assert.deepEqual([...m.mem.subarray(0x4f0, 0x4f3)], [0xcf, 0, 0]);
      assert.equal(m.mouse.installed, false);
    }
  });

  it('is found (the vector is not an IRET) and resets: AX = FFFFh, 2 buttons, the cursor hidden in the middle', () => {
    const { m, word } = load(`org 100h
  mov ax, 3533h
  int 21h
  mov al, [es:bx]
  mov [first], al
  xor ax, ax
  int 33h
  mov [ax0], ax
  mov [bx0], bx
  mov ax, 3
  int 33h
  mov [x], cx
  mov [y], dx
  ret
first db 0, 0
ax0 dw 0
bx0 dw 0
x dw 0
y dw 0`);
    assert.equal(m.run(100000), 'exit');
    assert.notEqual(word('first') & 0xff, 0xcf);
    assert.equal(word('ax0'), 0xffff);
    assert.equal(word('bx0'), 2);
    assert.equal(word('x'), 320);
    assert.equal(word('y'), 96, 'the middle, on a text cell');
    assert.equal(m.mouse.installed, true);
    assert.equal(m.mouse.visible, false);
  });

  it('follows the host\'s moves and buttons: position in text cells, press counts (05h), mickeys (0Bh), ranges', () => {
    const { m, word } = load(`org 100h
  xor ax, ax
  int 33h
  mov ax, 1
  int 33h
  int3                      ; the host moves the mouse and presses the left button here
  mov ax, 3
  int 33h
  mov [btn], bx
  mov [x], cx
  mov [y], dx
  mov ax, 5
  xor bx, bx
  int 33h
  mov [presses], bx
  mov [px], cx
  mov ax, 0Bh
  int 33h
  mov [mx], cx
  mov [my], dx
  mov ax, 7                 ; x range 100..200: the cursor moves into it
  mov cx, 200
  mov dx, 100
  int 33h
  mov ax, 3
  int 33h
  mov [x2], cx
  ret
btn dw 0
x dw 0
y dw 0
presses dw 0
px dw 0
mx dw 0
my dw 0
x2 dw 0`);
    assert.equal(m.run(100000), 'breakpoint');
    assert.equal(m.mouse.visible, true);
    m.mouseTo(0.75, 0.25);
    m.mouseButtons(1);
    assert.equal(m.run(100000), 'exit');
    assert.equal(word('btn'), 1);
    assert.equal(word('x'), 480);
    assert.equal(word('y'), 48);
    assert.equal(word('presses'), 1);
    assert.equal(word('px'), 480);
    assert.equal(word('mx'), 480 - 320, 'x: 8 mickeys per 8 pixels');
    assert.equal(word('my'), (48 - 96) * 2 & 0xffff, 'y: 16 mickeys per 8 pixels');
    assert.equal(word('x2'), 200);
  });

  it('moves by mickeys (Pointer Lock): 8 mickeys = 8 pixels across, 16 = 8 pixels down', () => {
    const { m } = load('org 100h\n  xor ax, ax\n  int 33h\n  int3\n  ret');
    m.run(100000);
    const { x, y } = m.mouse;
    m.mouseBy(16, 32);
    assert.equal(m.mouse.x, x + 16);
    assert.equal(m.mouse.y, y + 16);
  });

  it('uses 640 x 200 coordinates in mode 13h (x even) and takes a graphics cursor (09h)', () => {
    const { m } = load(`org 100h
  mov ax, 13h
  int 10h
  xor ax, ax
  int 33h
  mov ax, 9
  mov bx, 3
  mov cx, 4
  mov dx, shape
  int 33h
  int3
  ret
shape: dw 16 dup (0FFFFh)
  dw 16 dup (5555h)`);
    m.run(100000);
    m.mouseTo(0.5, 0.5);
    const s = m.mouse;
    assert.equal(s.width, 640);
    assert.equal(s.height, 200);
    assert.equal(s.x, 320);
    assert.equal(s.y, 100);
    assert.equal(s.hotX, 3);
    assert.equal(s.hotY, 4);
    assert.equal(s.masks[16], 0x5555);
  });

  it('calls the program\'s handler (0Ch) like an interrupt, with the event in AX, BX, CX, DX, and keeps the registers', () => {
    const { m, word } = load(`org 100h
  xor ax, ax
  int 33h
  push cs
  pop es
  mov ax, 0Ch
  mov cx, 2                 ; left button pressed
  mov dx, handler
  int 33h
  mov bp, 1234h
  mov si, 5678h
wait_click:
  cmp word [count], 0
  je wait_click
  mov [bp_after], bp
  mov [si_after], si
  ret
handler:                    ; a far procedure
  inc word [cs:count]
  mov [cs:events], ax
  mov [cs:hx], cx
  mov [cs:hbtn], bx
  retf
count dw 0
events dw 0
hx dw 0
hbtn dw 0
bp_after dw 0
si_after dw 0`);
    assert.equal(m.run(50000), 'ok', 'waiting for the click');
    m.mouseTo(0.25, 0.5);       // movement alone: not in the mask
    m.run(50000);
    assert.equal(word('count'), 0);
    m.mouseButtons(1);
    assert.equal(m.run(100000), 'exit');
    assert.equal(word('count'), 1);
    assert.equal(word('events'), 2);
    assert.equal(word('hx'), 160);
    assert.equal(word('hbtn'), 1);
    assert.equal(word('bp_after'), 0x1234);
    assert.equal(word('si_after'), 0x5678);
  });

  it('holds an event back while the timer interrupt is in service, also after its STI, until the EOI', () => {
    const { m, word } = load(`org 100h
  xor ax, ax
  int 33h
  push cs
  pop es
  mov ax, 0Ch
  mov cx, 2
  mov dx, handler
  int 33h
  mov ax, 2508h             ; our own timer interrupt
  mov dx, timer
  int 21h
again:
  cmp word [count], 0
  je again
  mov ax, 4C00h
  int 21h
timer:
  push ax
  push cx
  mov word [cs:state], 1    ; in service
  sti                       ; (a handler may do this: only more important interrupts come through)
  mov cx, 20000
.busy: loop .busy
  mov word [cs:state], 2    ; the EOI is next
  mov al, 20h
  out 20h, al
  mov cx, 100
.after: loop .after
  mov word [cs:state], 0
  pop cx
  pop ax
  iret
handler:
  inc word [cs:count]
  push ax
  mov ax, [cs:state]
  mov [cs:seen], ax
  pop ax
  retf
state dw 0
count dw 0
seen dw 9`);
    for (let i = 0; i < 2000 && word('state') !== 1; i++) m.run(500);
    assert.equal(word('state'), 1);
    m.mouseButtons(1);
    m.run(2000);
    assert.equal(word('state'), 1);
    assert.equal(word('count'), 0, 'not in the middle of the timer interrupt');
    assert.equal(m.run(200000), 'exit');
    assert.equal(word('count'), 1);
    assert.equal(word('seen'), 2, 'right after the EOI');
  });

  const TICKS = (divisor) => `org 100h
  xor ax, ax
  int 33h
  push cs
  pop es
  mov ax, 0Ch
  mov cx, 2
  mov dx, handler
  int 33h
  mov ax, 2508h
  mov dx, timer
  int 21h
  mov al, 36h
  out 43h, al
  mov ax, ${divisor}
  out 40h, al
  mov al, ah
  out 40h, al
again: jmp again
timer:
  push ax
  inc word [cs:ticks]
  mov al, 20h
  out 20h, al
  pop ax
  iret
handler:
  inc word [cs:count]
  push ax
  mov ax, [cs:ticks]
  mov [cs:seen], ax
  pop ax
  retf
ticks dw 0
count dw 0
seen dw 0`;
  it('lets a timer tick go first that is due during the handler\'s first instructions', () => {
    const { m, word } = load(TICKS(20000));
    const next = () => { const t = word('ticks'); while (word('ticks') === t) m.run(1); return m.cpu.icount; };
    next();
    const a = next(), period = next() - a, t = word('ticks');
    m.run(period - 60);
    assert.equal(word('ticks'), t);
    m.mouseButtons(1);
    m.run(40);
    assert.equal(word('count'), 0, 'the tick is close: wait');
    m.run(200);
    assert.equal(word('count'), 1);
    assert.equal(word('seen'), t + 1, 'after the tick');
    m.mouseButtons(0);
    next();
    m.mouseButtons(1);
    m.run(40);
    assert.equal(word('count'), 2, 'no tick is close: at once');
  });

  it('a very fast timer doesn\'t hold the mouse up', () => {
    const { m, word } = load(TICKS(150));
    const t0 = (m.run(20000), word('ticks')), i0 = m.cpu.icount;
    m.run(20000);
    assert.ok((m.cpu.icount - i0) / (word('ticks') - t0) < 256, 'less than 256 instructions a tick');
    m.mouseButtons(1);
    m.run(600);
    assert.equal(word('count'), 1);
  });
});
