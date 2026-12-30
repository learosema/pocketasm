import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok, run } from './helpers.mjs';
import { EXAMPLES } from '../js/examples.js';

describe('machine', () => {
  describe('DOS', () => {
    it('runs nothing more once the program has exited (run, stepOne, stepOver)', () => {
      const m = new Machine();
      m.load(ok('org 100h\n  mov ax, 4C00h\n  int 21h\n').bytes, 0x100);
      assert.equal(m.run(100000), 'exit');
      const ic = m.cpu.icount, ip = m.cpu.ip, cs = m.cpu.s[1];
      assert.equal(m.run(1000), 'exit');
      assert.equal(m.stepOne(), 'exit');
      assert.equal(m.stepOver(0), 'exit');
      assert.deepEqual([m.cpu.icount, m.cpu.ip, m.cpu.s[1]], [ic, ip, cs], 'not one more instruction');
    });

    it('prints a $-string via INT 21h and exits with a code', () => {
      const { m, res } = run(`org 100h
  mov ah, 9
  mov dx, msg
  int 21h
  mov ax, 4c07h
  int 21h
msg db 'Hello, DOS!', 13, 10, '$'`);
      assert.equal(res, 'exit');
      assert.equal(m.output, 'Hello, DOS!\r\n');
      assert.equal(m.exitCode, 7);
    });

    it('ends a COM program that just returns via INT 20h in the PSP', () => {
      const { m, res } = run(`org 100h
  mov ax, 5
  ret`);
      assert.equal(res, 'exit');
      assert.match(m.stopReason, /INT 20h/);
    });

    it('stops the machine on a divide error', () => {
      const { m, res } = run(`org 100h
  xor bx, bx
  mov ax, 10
  div bx
  nop`);
      assert.equal(res, 'exit');
      assert.match(m.stopReason, /Divide/);
    });
  });

  describe('VGA', () => {
    it('resets the whole palette, including the unused entries 248-255, when the next program loads', () => {
      const { m } = run(`org 100h
  mov dx, 3C8h
  mov al, 250
  out dx, al
  inc dx
  mov al, 63
  out dx, al
  out dx, al
  out dx, al
  ret
`);
      assert.deepEqual([...m.pal.slice(250 * 3, 250 * 3 + 3)], [63, 63, 63]);
      m.load(ok('org 100h\nret\n').bytes, 0x100);
      assert.deepEqual([...m.pal.slice(248 * 3)], new Array(24).fill(0));
    });

    it('draws pixels in mode 13h and reads the DAC back via ports', () => {
      const { m, res } = run(`org 100h
  mov ax, 13h
  int 10h
  mov ax, 0A000h
  mov es, ax
  mov di, 320*10+5
  mov al, 77
  stosb
  mov dx, 3C8h
  mov al, 77
  out dx, al
  inc dx
  mov al, 63
  out dx, al
  mov al, 32
  out dx, al
  mov al, 16
  out dx, al
  mov dx, 3C7h
  mov al, 77
  out dx, al
  mov dx, 3C9h
  in al, dx
  mov bl, al
  in al, dx
  mov bh, al
  in al, dx
  mov cl, al
  mov ax, 4c00h
  int 21h`);
      assert.equal(res, 'exit');
      assert.equal(m.mode, 0x13);
      assert.equal(m.mem[0xa0000 + 320 * 10 + 5], 77);
      assert.deepEqual([...m.pal.slice(77 * 3, 77 * 3 + 3)], [63, 32, 16]);
      assert.equal(m.cpu.r[3] & 0xffff, (32 << 8) | 63);
      assert.equal(m.cpu.r[1] & 0xff, 16);
    });

    it('sets up the default palette', () => {
      const { m } = run('org 100h\n mov ax,13h\n int 10h\n ret');
      assert.deepEqual([...m.pal.slice(12, 15)], [42, 0, 0]); // 4: red
      assert.deepEqual([...m.pal.slice(15 * 3, 15 * 3 + 3)], [63, 63, 63]); // 15: white
      assert.deepEqual([...m.pal.slice(32 * 3, 32 * 3 + 3)], [0, 0, 63]); // 32: colour ramps start
      assert.deepEqual([...m.pal.slice(36 * 3, 36 * 3 + 3)], [63, 0, 63]);
    });

    it('lets a vertical retrace loop terminate', () => {
      const { res } = run(`org 100h
  mov dx, 3DAh
@@: in al, dx
  test al, 8
  jnz @b
@@: in al, dx
  test al, 8
  jz @b
  ret`);
      assert.equal(res, 'exit');
    });

    it('keeps the retrace in step with the PIT when the speed changes (Max retunes it all the time)', () => {
      // Second Reality times its page flips with the PIT, locked to the retrace once: the retrace must stay at the
      // same PIT phase whatever the instructions per frame, or its flips land mid-frame (a seam in the scroller)
      const { m, r } = run(`org 100h
  mov dx, 3DAh
again:
@@: in al, dx
  test al, 8
  jnz @b
@@: in al, dx
  test al, 8
  jz @b
  inc word [count]
  jmp again
count dw 0`, { budget: 1 });
      const at = (m.loadSeg << 4) + r.symbols.get('count').v, frame = 1193182 / 70;
      const count = () => m.mem[at] | (m.mem[at + 1] << 8);
      const speeds = [20000, 37000, 26000, 31000, 20000, 45000];
      let seen = count(), edges = 0;
      for (let i = 0; edges < 24 && i < 100000; i++) {
        m.run(100);
        if (count() === seen) continue;
        seen = count(); edges++;
        const phase = (m.x.pa_pit_now() / frame) % 1;
        assert.ok(Math.abs(phase - 0.9) < 0.02, `retrace ${edges} began at frame phase ${phase.toFixed(3)}, ipf ${m.ipf}`);
        if (edges % 4 === 0) m.ipf = speeds[edges / 4];
      }
      assert.equal(edges, 24);
    });

    it('writes text mode output via B800 and teletype', () => {
      const { m } = run(`org 100h
  mov ax, 0B800h
  mov es, ax
  mov word [es:0], 0x1F41
  mov ah, 0Eh
  mov al, 'Z'
  int 10h
  ret`);
      assert.equal(m.mem[0xb8000], 0x5a); // teletype output replaced the 'A' at the cursor position
      assert.equal(m.mem[0xb8001], 0x07);
    });
  });

  describe('keyboard and timer', () => {
    it('blocks INT 16h until a key is available', () => {
      const { m, res } = run(`org 100h
  xor ax, ax
  int 16h
  mov bx, ax
  ret`);
      assert.equal(res, 'wait');
      m.key('KeyA', 'a', true);
      assert.equal(m.run(100000), 'exit');
      assert.equal(m.cpu.r[3] & 0xffff, (0x1e << 8) | 0x61);
    });

    it('INT 16h gives the BIOS codes of keys with Ctrl, Alt and Shift, and of F11 and F12', () => {
      const { m } = run('org 100h\nagain:\n mov ah, 10h\n int 16h\n mov bx, ax\n jmp again\n');
      const code = (held, c, key) => {
        if (held) m.key(held, '', true);
        m.key(c, key, true); m.key(c, key, false);
        if (held) m.key(held, '', false);
        m.run(1000);
        return (m.cpu.r[3] & 0xffff).toString(16).padStart(4, '0');
      };
      for (const [held, c, key, want] of [
        [null, 'KeyC', 'c', '2e63'], ['ControlLeft', 'KeyC', 'c', '2e03'], ['ControlLeft', 'KeyC', 'C', '2e03'], ['AltLeft', 'KeyX', 'x', '2d00'], ['AltLeft', 'Digit1', '1', '7800'],
        ['ControlLeft', 'Enter', 'Enter', '1c0a'], ['ControlLeft', 'ArrowLeft', 'ArrowLeft', '7300'], ['ShiftLeft', 'Tab', 'Tab', '0f00'], ['ShiftLeft', 'KeyA', 'A', '1e41'],
        [null, 'F1', 'F1', '3b00'], ['ShiftLeft', 'F1', 'F1', '5400'], ['ControlLeft', 'F1', 'F1', '5e00'], ['AltLeft', 'F4', 'F4', '6b00'],
        [null, 'F11', 'F11', '8500'], [null, 'F12', 'F12', '8600'], ['ShiftLeft', 'F12', 'F12', '8800'], ['ControlLeft', 'F11', 'F11', '8900'], ['AltLeft', 'F12', 'F12', '8c00'],
        ['ControlLeft', 'KeyQ', '@', '1040'], // AltGr on Windows: Ctrl is down too
      ]) assert.equal(code(held, c, key), want, `${held} ${c}`);
    });

    it('reports Shift, Ctrl and Alt with INT 16h AH=02h and at 0040:0017, without buffering them as keys', () => {
      const { m, res, r } = run(`org 100h
again:  mov ah, 2
        int 16h
        mov [state], al
        mov ah, 1
        int 16h
        jz again
        xor ax, ax
        int 16h
        ret
state   db 0`);
      assert.equal(res, 'ok');
      const state = () => m.mem[(m.loadSeg << 4) + r.symbols.get('state').v];
      for (const [code, bit] of [['ShiftRight', 1], ['ShiftLeft', 2], ['ControlLeft', 4], ['AltLeft', 8]]) {
        m.key(code, '', true); m.run(2000);
        assert.equal(state() & bit, bit, code + ' down');
        assert.equal(m.mem[0x417] & bit, bit, code + ' at 0040:0017');
      }
      for (const code of ['ShiftRight', 'ShiftLeft', 'ControlLeft', 'AltLeft']) m.key(code, '', false);
      m.run(2000);
      assert.equal(state(), 0, 'all released');
      assert.notEqual(m.run(2000), 'exit', 'the modifier keys are not in the key buffer');
      m.key('KeyA', 'a', true);
      assert.equal(m.run(100000), 'exit');
    });

    it('calls a hooked INT 9 handler that reads port 60h', () => {
      const { m, res, r } = run(`org 100h
  xor ax, ax
  mov es, ax
  cli
  mov word [es:9*4], handler
  mov [es:9*4+2], cs
  sti
@@: cmp byte [got], 0
  je @b
  ret
handler:
  push ax
  in al, 60h
  mov [got], al
  mov al, 20h
  out 20h, al
  pop ax
  iret
got db 0`, { budget: 20000 });
      assert.equal(res, 'ok');
      m.key('Space', ' ', true);
      assert.equal(m.run(100000), 'exit');
      assert.equal(m.mem[(m.loadSeg << 4) + r.symbols.get('got').v], 0x39); // make code of Space
    });

    it('advances the INT 1Ah tick counter with virtual time', () => {
      const { res } = run(`org 100h
  mov ah, 0
  int 1ah
  mov si, dx
@@: mov ah, 0
  int 1ah
  cmp dx, si
  je @b
  ret`);
      assert.equal(res, 'exit');
    });
  });

  describe('PIT, PIC and BIOS timer', () => {
    it('delivers a pending IRQ right after a BIOS stub\'s IRET turns interrupts back on', () => {
      // IRQ 0 waits (cli, polled in the PIC's request register); then a far jump into the INT 15h stub with IF set in
      // the flags image: the IRQ comes right after the stub's IRET, not at the next event (up to 2048 instructions later)
      const r = ok(`org 100h
  cli
  xor ax, ax
  mov es, ax
  mov word [es:8*4], handler
  mov [es:8*4+2], cs
wait: in al, 20h
  test al, 1
  jz wait
  pushf
  pop ax
  or ax, 200h
  push ax
  push cs
  push back
  mov ah, 88h
  mov cx, 1234h
  jmp 0F000h:0FF15h
back:
  xor cx, cx
@@: inc cx
  jmp @b
handler:
  cmp byte [hit], 0
  jne .done
  mov [seen], cx
  mov byte [hit], 1
.done:
  mov al, 20h
  out 20h, al
  iret
hit db 0
seen dw 0FFFFh
`);
      const m = new Machine();
      m.load(r.bytes, r.org);
      for (let i = 0; i < 20 && !m.mem[m.loadSeg * 16 + r.org + r.bytes.length - 3]; i++) m.run(20000);
      const at = m.loadSeg * 16 + r.org + r.bytes.length - 3;
      assert.equal(m.mem[at], 1, 'the handler ran');
      const seen = m.mem[at + 1] | (m.mem[at + 2] << 8);
      assert.ok(seen === 0x1234 || seen < 4, `delivered after ${seen.toString(16)}h loop steps`);
    });

    const SECOND = 20000 * 70; // instructions per virtual second at the default speed
    // hooks INT 8 with a handler that counts into [count] (and sends an EOI unless `eoi` is false)
    const hook8 = (setup, { eoi = true } = {}) => `org 100h
  cli
  xor ax, ax
  mov es, ax
  mov word [es:8*4], handler
  mov [es:8*4+2], cs
${setup}
  sti
@@: jmp @b
handler:
  inc word [cs:count]
${eoi ? '  push ax\n  mov al, 20h\n  out 20h, al\n  pop ax' : ''}
  iret
count dw 0`;
    const word = (m, r, name) => m.mem[(m.loadSeg << 4) + r.symbols.get(name).v] | (m.mem[(m.loadSeg << 4) + r.symbols.get(name).v + 1] << 8);

    it('reprograms channel 0: about 1000 timer interrupts per second with count 1193', () => {
      const { m, r } = run(hook8('  mov al, 36h\n  out 43h, al\n  mov ax, 1193\n  out 40h, al\n  mov al, ah\n  out 40h, al'), { budget: SECOND });
      const n = word(m, r, 'count');
      assert.ok(Math.abs(n - 1000) <= 2, `${n} interrupts`);
    });

    it('delivers 18.2 timer interrupts per second with the BIOS default', () => {
      const { m, r } = run(hook8(''), { budget: SECOND * 2 });
      const n = word(m, r, 'count');
      assert.ok(n >= 36 && n <= 37, `${n} interrupts in 2 s`);
    });

    it('blocks further timer interrupts until the handler sends an EOI', () => {
      const { m, r } = run(hook8('', { eoi: false }), { budget: SECOND });
      assert.equal(word(m, r, 'count'), 1);
    });

    it('does not deliver a masked IRQ (port 21h)', () => {
      const { m, r } = run(hook8('  in al, 21h\n  or al, 1\n  out 21h, al'), { budget: SECOND });
      assert.equal(word(m, r, 'count'), 0);
      assert.equal(m.ticks, 0);
    });

    it('counts BIOS ticks at 0040:006C and calls a hooked INT 1Ch', () => {
      const { m, r } = run(`org 100h
  mov ax, 251Ch
  mov dx, tick
  int 21h
@@: jmp @b
tick:
  inc word [cs:count]
  iret
count dw 0`, { budget: SECOND });
      assert.ok(m.ticks >= 18 && m.ticks <= 19, `${m.ticks} ticks`);
      assert.equal(word(m, r, 'count'), m.ticks);
    });

    it('latches a decreasing count and reads the status back', () => {
      const { m, r } = run(`org 100h
  mov al, 0B4h          ; channel 2, lo/hi, mode 2
  out 43h, al
  mov al, 0FFh
  out 42h, al
  out 42h, al
  in al, 61h
  or al, 1              ; gate on
  out 61h, al
  mov al, 80h           ; latch channel 2
  out 43h, al
  in al, 42h
  mov ah, al
  in al, 42h
  xchg al, ah
  mov [first], ax
  mov cx, 100
@@: loop @b
  mov al, 80h
  out 43h, al
  in al, 42h
  mov ah, al
  in al, 42h
  xchg al, ah
  mov [second], ax
  mov al, 0E8h          ; read-back: status of channel 2
  out 43h, al
  in al, 42h
  mov [status], al
  ret
first dw 0
second dw 0
status db 0`);
      const a = word(m, r, 'first'), b = word(m, r, 'second');
      assert.ok(a > b && a - b > 50 && a <= 0xffff, `first ${a}, second ${b}`);
      assert.equal(m.mem[(m.loadSeg << 4) + r.symbols.get('status').v] & 0x3f, 0x34); // lo/hi, mode 2, binary
    });

    it('a control word stops the counter where it is until a new count comes (Second Reality times a frame so)', () => {
      // count FFFFh, some time, control word 36h, read: the elapsed count (both reads alike, later too); we used to
      // return the reload value FFFFh, so the demo measured a frame of length 0 and ran its timer at 18.2 Hz
      const { m, r } = run(`org 100h
  cli
  mov al, 36h           ; channel 0, lo/hi, mode 3
  out 43h, al
  mov al, 0FFh
  out 40h, al
  out 40h, al
  mov cx, 2000
@@: loop @b
  mov al, 36h           ; the control word alone: the counter stops
  out 43h, al
  in al, 40h
  mov ah, al
  in al, 40h
  xchg al, ah
  mov [first], ax
  mov cx, 2000          ; time passes, the count doesn't
@@: loop @b
  in al, 40h
  mov ah, al
  in al, 40h
  xchg al, ah
  mov [second], ax
  xor al, al            ; a new count: it runs again (18.2 Hz for the BIOS)
  out 40h, al
  out 40h, al
  sti
  ret
first dw 0
second dw 0`);
      const a = word(m, r, 'first'), b = word(m, r, 'second');
      assert.ok(a < 0xff00 && a > 0x1000, `stopped at ${a.toString(16)}`);
      assert.equal(b, a);
    });

    it('channel 2 holds its count while the gate is low (speed tests: MadTV)', () => {
      // gate on, a short loop, gate off, then read the count without a latch command: a real 8254 in mode 2 stops
      // where it is; we used to return the reload value (0 here), so the game's elapsed time was 0 (divide error)
      const { m, r } = run(`org 100h
  in al, 61h
  and al, 0FCh
  out 61h, al
  mov ah, al
  mov al, 0B4h          ; channel 2, lo/hi, mode 2
  out 43h, al
  xor al, al            ; count 0 = 65536
  out 42h, al
  out 42h, al
  mov cx, 100h
  mov dx, 388h
  mov al, ah
  or al, 1              ; gate on
  out 61h, al
@@: in al, dx
  loop @b
  mov al, ah            ; gate off
  out 61h, al
  in al, 42h
  mov bl, al
  in al, 42h
  mov bh, al
  mov [held], bx
  mov cx, 100h          ; time passes, the count doesn't
@@: loop @b
  in al, 42h
  mov bl, al
  in al, 42h
  mov bh, al
  mov [later], bx
  ret
held dw 0
later dw 0`);
      const held = word(m, r, 'held'), later = word(m, r, 'later');
      assert.ok(held > 0 && held < 0xffff, `held ${held}`);
      assert.equal(later, held, 'stays while the gate is low');
    });

    it('toggles the refresh bit (port 61h bit 4)', () => {
      const { m, r } = run(`org 100h
  xor bx, bx
  mov cx, 1000
  in al, 61h
  mov ah, al
@@: in al, 61h
  xor ah, al
  test ah, 10h
  jz .same
  inc bx
.same:
  mov ah, al
  loop @b
  mov [flips], bx
  ret
flips dw 0`);
      assert.ok(word(m, r, 'flips') > 10);
    });

    it('wakes a halted CPU with the next timer interrupt', () => {
      const { m, res } = run('org 100h\n  sti\n  hlt\n  mov bx, 1\n  ret');
      assert.equal(res, 'exit');
      assert.equal(m.cpu.r[3] & 0xffff, 1);
      assert.equal(m.ticks, 1);
    });

    it('stops on hlt with interrupts disabled', () => {
      const { res } = run('org 100h\n  cli\n  hlt\n  ret');
      assert.equal(res, 'halt');
    });

    it('keeps timer interrupts running while INT 16h waits for a key', () => {
      const { m, res } = run('org 100h\n  xor ax, ax\n  int 16h\n  ret', { budget: SECOND });
      assert.equal(res, 'wait');
      assert.ok(m.ticks >= 18, `${m.ticks} ticks`);
      m.key('KeyA', 'a', true);
      assert.equal(m.run(100000), 'exit');
    });

    it('waits CX:DX microseconds with INT 15h/86h', () => {
      const { m, res } = run('org 100h\n  mov ah, 86h\n  mov cx, 7\n  mov dx, 0A120h   ; 500,000 us\n  int 15h\n  ret', { budget: SECOND });
      assert.equal(res, 'exit');
      assert.ok(Math.abs(m.cpu.icount - SECOND / 2) < 3000, `${m.cpu.icount} instructions`);
      const w = run('org 100h\n  mov ah, 86h\n  mov cx, 7\n  int 15h\n  ret', { budget: 1000 }).m;
      assert.ok(w.cpu.waiting && !w.waitingForKey, 'a timed wait is not a wait for a key');
    });

    it('runs a timer interrupt invisibly when it arrives during a step', () => {
      const r = ok('org 100h\n@@: inc ax\n  jmp @b');
      const m = new Machine();
      m.load(r.bytes, r.org);
      m.run(m.nextTick - m.cpu.icount - 1); // the tick is due during the next steps
      for (let i = 0; i < 4; i++) {
        assert.equal(m.stepOne(), 'ok');
        assert.equal(m.cpu.s[1], m.loadSeg, 'stopped inside the BIOS');
      }
      assert.equal(m.ticks, 1);
    });

    it('plays a 1000 Hz tone on the PC speaker', () => {
      const r = ok(`org 100h
  mov al, 0B6h          ; channel 2, lo/hi, mode 3
  out 43h, al
  mov ax, 1193
  out 42h, al
  mov al, ah
  out 42h, al
  in al, 61h
  or al, 3              ; gate + speaker on
  out 61h, al
@@: jmp @b`);
      const m = new Machine();
      m.audioRate = 48000;
      m.load(r.bytes, r.org);
      m.audioRate = 48000;
      let samples = [];
      for (let i = 0; i < 70; i++) { m.run(20000); const a = m.renderAudio(); if (a) samples.push(...a); }
      // one virtual second of audio
      assert.ok(Math.abs(samples.length - 48000) < 100, `${samples.length} samples`);
      let rising = 0;
      for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 && samples[i] >= 0) rising++;
      assert.ok(Math.abs(rising - 1000) <= 5, `${rising} periods`);
    });

    it('plays the melody example to the end', () => {
      const ex = EXAMPLES.find((e) => e.id === 'music');
      const r = ok(ex.code);
      const m = new Machine();
      m.audioRate = 48000;
      m.load(r.bytes, r.org);
      let res = 'ok', sound = 0;
      for (let i = 0; i < 70 * 30 && (res === 'ok' || res === 'wait'); i++) { res = m.run(20000); const a = m.renderAudio(); if (a) sound += a.length; }
      assert.equal(res, 'exit');
      assert.match(m.output, /Playing a melody/);
      assert.ok(sound > 48000 * 5, `${sound} samples of sound`);
    });

    it('is silent when the speaker is off', () => {
      const m = new Machine();
      m.load(ok('org 100h\n@@: jmp @b').bytes, 0x100);
      m.audioRate = 48000;
      m.run(100000);
      assert.equal(m.renderAudio(), null);
    });
  });

  describe('debugger', () => {
    it('steps over a call', () => {
      const r = ok(`org 100h
  call sub1
  mov ax, 1
  ret
sub1:
  mov bx, 2
  ret`);
      const m = new Machine();
      m.load(r.bytes, r.org);
      assert.equal(m.stepOver(0x103), 'running');
      assert.equal(m.run(10000), 'until');
      assert.equal(m.cpu.ip, 0x103);
      assert.equal(m.cpu.r[3] & 0xffff, 2);
    });

    it('continues from a breakpoint with a plain run (no step needed)', () => {
      const r = ok(`org 100h
  mov cx, 3
again:
  inc ax
  loop again
  ret`);
      const m = new Machine();
      m.load(r.bytes, r.org);
      m.breakpoints.add((m.loadSeg << 4) + r.symbols.get('again').v);
      for (let hit = 1; hit <= 3; hit++) {
        assert.equal(m.run(1000), 'breakpoint');
        assert.equal(m.cpu.r[0] & 0xffff, hit - 1);
      }
      assert.equal(m.run(1000), 'exit');
      assert.equal(m.cpu.r[0] & 0xffff, 3);
    });

    it('continues after stepping over onto a breakpoint line', () => {
      const r = ok(`org 100h
  call sub1
next:
  mov ax, 1
  ret
sub1:
  ret`);
      const m = new Machine();
      m.load(r.bytes, r.org);
      m.breakpoints.add((m.loadSeg << 4) + r.symbols.get('next').v);
      assert.equal(m.stepOver(r.symbols.get('next').v), 'running');
      assert.equal(m.run(1000), 'until');
      assert.equal(m.run(1000), 'exit');
    });
  });

  describe('speed', () => {
    it('reschedules the pending timer tick when ipf changes', () => {
      const m = new Machine();
      m.load(ok('org 100h\n@@: jmp @b').bytes, 0x100);
      m.ipf = 500000; // Turbo
      m.run(10); // schedules the next tick ~1.9M instructions ahead
      const turboGap = m.nextTick - m.cpu.icount;
      m.ipf = 2000; // Slow
      const slowGap = m.nextTick - m.cpu.icount;
      assert.ok(Math.abs(slowGap - turboGap * 2000 / 500000) < 1, `gap ${slowGap}`);
      const ticks = m.ticks;
      m.run(2000 * 4); // a tick period at Slow is ~7,700 instructions
      assert.ok(m.ticks > ticks, 'timer tick did not arrive');
    });
  });
});

describe('what tiny intros count on (#209)', () => {
  it('a program starts with the registers that DOS leaves, and 9FFFh as the end of its memory', () => {
    const m = new Machine();
    m.load(ok('org 100h\nret').bytes, 0x100);
    const psp = m.loadSeg;
    assert.deepEqual([...m.cpu.r].map((v) => v.toString(16)), [0, 0xff, psp, 0, 0xfffe, 0x91c, 0x100, 0xfffe].map((v) => v.toString(16)), 'ax cx dx bx sp bp si di');
    assert.equal(m.mem[(psp << 4) + 2] | (m.mem[(psp << 4) + 3] << 8), 0x9fff);
  });
  it('INT 10h/0Ch with 256 colours: an x past the right edge goes on in the lines below, and 0Dh reads it there', () => {
    const put = (setMode) => `org 100h
  ${setMode}
  int 10h
  mov ax, 0C05h
  mov bx, 0
  mov cx, 2057
  mov dx, 3
  int 10h
  mov ax, 0C07h        ; far outside: nothing
  mov cx, 0FFFFh
  mov dx, 0FFFFh
  int 10h
  mov ah, 0Dh
  mov cx, 2057
  mov dx, 3
  int 10h
  ret`;
    for (const [mode, width] of [['mov ax, 13h', 320], ['mov ax, 4F02h\n mov bx, 105h', 1024]]) {
      const { m } = run(put(mode)), f = m.renderFrame(), at = 3 * width + 2057;
      assert.deepEqual([f.width, f.pixels[at], f.pixels.reduce((n, p) => n + (p !== 0), 0), m.cpu.r[0] & 0xff], [width, 5, 1, 5], mode);
    }
  });
  it('INT 10h/0Ch with 16 colours: an x outside the picture is left out', () => {
    const { m } = run('org 100h\n mov ax, 12h\n int 10h\n mov ax, 0C05h\n mov cx, 700\n mov dx, 3\n int 10h\n ret');
    assert.ok(m.renderFrame().pixels.every((p) => p === 0));
  });
});

describe('the debugger edits the machine (round 7)', () => {
  it('sets registers (a segment register like mov: its base follows), the flags (defined bits) and memory', () => {
    const m = new Machine();
    const r = ok('org 100h\n  mov ax, [es:0]\n  ret');
    m.load(r.bytes, r.org);
    m.edit({ reg: 0, value: 0x12345678 });
    m.edit({ reg: 8, value: 0x2000 }); // es
    m.edit({ poke: { lin: 0x20000, bytes: [0xcd, 0xab] } });
    m.edit({ fl: 0xffffffff });
    assert.equal(m.cpu.r[0], 0x12345678);
    assert.equal(m.cpu.s[0], 0x2000);
    assert.equal(m.x.pa_get_fl(), 0x3d7fd7, 'the defined bits but VM, bit 1 set');
    m.edit({ fl: 0x202 });
    m.run(10);
    assert.equal(m.cpu.r[0] & 0xffff, 0xabcd, 'mov ax, [es:0] read the poked bytes through the new ES');
  });
});

describe('continuing from a breakpoint while an interrupt is pending', () => {
  // the breakpoint was skipped for one instruction: with an interrupt pending (a key released after the stop) that was
  // the handler's first one, and the handler returned to the breakpoint, which stopped again (#94)
  const SRC = `org 100h
  mov ax, 2509h
  mov dx, handler
  int 21h
again: inc bx
  cmp bx, 3
  jb again
  ret
handler: inc cx
  push ax
  in al, 60h
  mov al, 20h
  out 20h, al
  pop ax
  iret`;
  const start = () => {
    const m = new Machine(), r = ok(SRC);
    m.load(r.bytes, r.org);
    m.cpu.r[3] = m.cpu.r[1] = 0;
    const at = (name) => m.loadBase - 0x100 + r.symbols.get(name).v;
    m.breakpoints.add(at('again'));
    assert.equal(m.run(1e5), 'breakpoint');
    return { m, at, bx: () => m.cpu.r[3] & 0xffff, cx: () => m.cpu.r[1] & 0xffff };
  };

  it('runs the handler and the instruction at the breakpoint, and stops there the next time round', () => {
    const { m, bx, cx } = start();
    for (const n of [1, 2]) {
      m.keyRaw(0x1c, 0, false);
      assert.equal(m.run(1e5), 'breakpoint');
      assert.deepEqual([bx(), cx()], [n, n], 'one time round, one interrupt');
    }
    m.keyRaw(0x1c, 0, false);
    assert.equal(m.run(1e5), 'exit');
  });

  it('also when the handler takes longer than the time slice', () => {
    const { m, bx, cx } = start();
    m.keyRaw(0x1c, 0, false);
    let res = 'ok', slices = 0;
    while (res === 'ok' && slices < 100) { res = m.run(1); slices++; }
    assert.equal(res, 'breakpoint');
    assert.ok(slices > 5);
    assert.deepEqual([bx(), cx()], [1, 1]);
  });

  it('stops at a breakpoint inside the handler', () => {
    const { m, at, bx, cx } = start();
    m.breakpoints.add(at('handler'));
    m.keyRaw(0x1c, 0, false);
    assert.equal(m.run(1e5), 'breakpoint');
    assert.equal(m.cpu.ip, (at('handler') - (m.loadBase - 0x100)) & 0xffff);
    assert.deepEqual([bx(), cx()], [0, 0]);
  });
});

describe('the trap flag (round 8)', () => {
  it('raises INT 1 after every instruction while TF is set (single-step tracing, as anti-debug code uses it)', () => {
    const { m, r, res } = run(`org 100h
  xor ax, ax
  mov es, ax
  mov word [es:1 * 4], trap
  mov [es:1 * 4 + 2], cs
  pushf
  pop ax
  or ax, 100h
  push ax
  popf                 ; TF on: traps start after the next instruction
  nop
  nop
  nop
  pushf
  pop ax
  and ax, 0FEFFh
  push ax
  popf                 ; TF off (the trap after this popf is the last one)
  nop
  ret
trap: inc word [count]
  iret
count dw 0`);
    assert.equal(res, 'exit', m.cpu.error);
    const a = (m.loadSeg << 4) + r.symbols.get('count').v;
    assert.equal(m.mem[a] | (m.mem[a + 1] << 8), 8, 'nop nop nop pushf pop and push popf');
  });
});
