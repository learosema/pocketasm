import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/machine.js';
import { ok, run } from './helpers.mjs';

describe('machine', () => {
  describe('DOS', () => {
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
  });
});
