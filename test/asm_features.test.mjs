import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { ok, hex } from './helpers.mjs';

describe('assembler', () => {
  describe('labels and jumps', () => {
    it('uses short jumps for forward references that are close', () => {
      const r = ok(`org 100h
start: jmp done
  nop
done: ret`);
      assert.equal(hex(r), 'eb 01 90 c3');
    });

    it('uses a near jump when the target is far away', () => {
      const r = ok(`org 100h
  jmp far_away
  db 200 dup (0x90)
far_away: ret`);
      assert.equal(r.bytes.length, 3 + 200 + 1);
      assert.equal(r.bytes[0], 0xe9);
    });

    it('scopes local .labels and resolves anonymous @@ labels', () => {
      const r = ok(`org 100h
a: mov cx, 3
.loop: loop .loop
b: mov cx, 2
.loop: loop .loop
@@: dec ax
jnz @b
jmp @f
nop
@@: ret`);
      assert.equal(r.symbols.get('a.loop').v, 0x103);
      assert.equal(r.symbols.get('b.loop').v, 0x108);
    });

    it('encodes far pointers and far jumps', () => {
      const r = ok(`jmp 0x1234:0x5678
call far dword [bx]
jmp far [di+2]
dd 0x1234:0x5678`);
      assert.equal(hex(r), 'ea 78 56 34 12 ff 1f ff 6d 02 78 56 34 12');
    });

    it('converges on a big program with many jumps', () => {
      let big = 'org 100h\n';
      for (let i = 0; i < 40; i++) big += `l${i}: jz l${(i * 7) % 40}\n  db ${i * 3} dup (0)\n`;
      const r = ok(big);
      assert.ok(r.passes < 15, 'passes ' + r.passes);
    });
  });

  describe('data and constants', () => {
    it('repeats any statement with times (FASM and NASM), $ advancing per repetition', () => {
      for (const syntax of ['fasm', 'nasm']) {
        const r = assemble(`org 100h
times 3 inc ax
x: times 2 dw 1234h
times 2 rep movsb
times 2 times 2 nop
times 12h-($-$$) db 0FFh
db 1`, { syntax });
        assert.deepEqual(r.errors, [], syntax);
        assert.equal(hex(r), '40 40 40 34 12 34 12 f3 a4 f3 a4 90 90 90 90 ff ff ff 01', syntax);
      }
    });

    it('handles data, strings, dup, equ and = constants', () => {
      const r = ok(`org 100h
COUNT = 4
SIZE equ 2*3
msg db 'Hi', 13, 10, '$'
tbl dw 1, 2, COUNT
buf rb 3
pad db 2 dup (1, 2)
len = $ - msg
mov ax, SIZE
mov cx, len`);
      assert.equal(hex(r).slice(0, 17), '48 69 0d 0a 24 01');
      assert.equal(r.symbols.get('len').v, 5 + 6 + 3 + 4);
    });

    it('picks the operand size from sized data labels', () => {
      const r = ok(`org 100h
mov [v], 5
mov ax, [w]
v db 0
w dw 0`);
      assert.equal(hex(r), 'c6 06 08 01 05 a1 09 01 00 00 00');
    });

    it('parses all number formats', () => {
      const r = ok('dw 0x10, 10h, $10, 10b, 17o, 10, 0FFh, 1_000');
      assert.equal(hex(r), '10 00 10 00 10 00 02 00 0f 00 0a 00 ff 00 e8 03');
    });

    it('lets shl bind tighter than + (FASM precedence)', () => {
      assert.equal(hex(ok('dw 1 + 1 shl 4')), '11 00');
    });

    it('supports label + instruction on one line, comments and char constants', () => {
      const r = ok(`org 0x100
x: mov al, 'A' ; comment with 'quote
   mov ah, "B"+1`);
      assert.equal(hex(r), 'b0 41 b4 43');
    });

    it('pads align with nop and knows $$', () => {
      const r = ok(`org 100h
db 1
align 4
db 2
x = $$`);
      assert.equal(hex(r), '01 90 90 90 02');
      assert.equal(r.symbols.get('x').v, 0x100);
    });
  });

  describe('macros and prefixes', () => {
    it('expands macros with parameters and local labels', () => {
      const r = ok(`org 100h
macro waitkey reg {
  local .again
  mov reg, 0
.again:
  dec reg
  jnz .again
}
waitkey ax
waitkey bx`);
      assert.equal(r.bytes.length, (3 + 1 + 2) + (3 + 1 + 2));
    });

    it('encodes rep/lock prefixes and string instructions', () => {
      const r = ok(`rep movsb
repne scasb
rep stosw
lock inc byte [bx]
movs byte [es:di], [si]
lods word [si]`);
      assert.equal(hex(r), 'f3 a4 f2 ae f3 ab f0 fe 07 a4 ad');
    });
  });

  describe('diagnostics and listing', () => {
    it('reports errors with line numbers', () => {
      const r = assemble(`org 100h
  mov ax, bogus
  frob ax
  mov al, bx
  add ax, 99999`);
      assert.equal(r.ok, false);
      assert.deepEqual(r.errors.map((e) => e.line), [2, 3, 4, 5]);
    });

    it('produces a listing with addresses and bytes', () => {
      assert.match(ok('org 100h\nmov ax, 1').listing, /0100  B80100/);
    });
  });
});

describe('NASM conditional assembly', () => {
  const nasm = (src) => assemble(src, { syntax: 'nasm' });
  it('keeps the line numbers (skipped lines are empty) and reports bad nesting', () => {
    const r = nasm('%if 0\n db 1\n%endif\n mov ax, bogus');
    assert.deepEqual(r.errors.map((e) => e.line), [4]);
    assert.match(nasm('%if 1\n db 1').errors[0].msg, /without '%endif'/);
    assert.match(nasm('%endif').errors[0].msg, /without '%if'/);
    assert.match(nasm('%if FOO\n%endif').errors[0].msg, /not a number or a %define/);
  });
  it('shows the inactive branch as comments when converting to FASM', async () => {
    const { nasmToFasm } = await import('../js/nasm.js');
    const out = nasmToFasm('%define com_file\n%ifdef com_file\norg 100h\n%else\norg 7c00h\n%endif\n');
    assert.match(out, /; %ifdef com_file/);
    assert.match(out, /^org 100h$/m);
    assert.match(out, /; org 7c00h/);
    assert.deepEqual(assemble(out, { syntax: 'fasm' }).errors, []);
  });
});

describe('dq and 64-bit expressions exactly (round 7)', () => {
  const bytes = (src, syntax = 'nasm') => [...ok(src, { syntax }).bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');
  it('keeps every bit of constants above 2^53 (hex, decimal, negative), in NASM and FASM syntax', () => {
    assert.equal(bytes('dq 0123456789ABCDEFh'), 'ef cd ab 89 67 45 23 01');
    assert.equal(bytes('dq 0x0123456789abcdef', 'fasm'), 'ef cd ab 89 67 45 23 01');
    assert.equal(bytes('dq 18446744073709551615'), 'ff ff ff ff ff ff ff ff');
    assert.equal(bytes('dq -9223372036854775807'), '01 00 00 00 00 00 00 80');
    assert.equal(bytes('dq 1.5'), '00 00 00 00 00 00 f8 3f', 'floats as before');
  });
  it('a constant that doesn\'t fit is an error', () => {
    assert.match(assemble('dq 18446744073709551616', { syntax: 'nasm' }).errors[0].msg, /out of range/);
  });
  it('computes 64-bit expressions exactly: NASM wraps at 64 bits (>> of a big value is logical), FASM keeps them exact', () => {
    assert.equal(bytes('dq (1 << 63) - 1'), 'ff ff ff ff ff ff ff 7f');
    assert.equal(bytes('dq (1 << 63) >> 4'), '00 00 00 00 00 00 00 08');
    assert.equal(bytes('dq 0x8000000000000000 + 0x8000000000000000'), '00 00 00 00 00 00 00 00', 'wraps');
    assert.equal(bytes('dq 0xfedcba9876543210 & 0x0000ffff0000ffff'), '10 32 00 00 98 ba 00 00', 'bitwise beyond 32 bits');
    assert.equal(bytes('big equ 1 << 40\ndq big * 3 + 1'), '01 00 00 00 00 03 00 00', 'a constant keeps its value');
    assert.equal(bytes('dq (1 shl 63) shr 4', 'fasm'), '00 00 00 00 00 00 00 08');
    assert.equal(bytes('dq -1 shr 1', 'fasm'), '00 00 00 00 00 00 00 00', "FASM's shr rounds toward zero");
    assert.match(assemble('dq 1 shl 64', { syntax: 'fasm' }).errors[0].msg, /out of range/, "FASM doesn't wrap");
    assert.equal(bytes('mov eax, 0x123456789 >> 4\nmov ebx, (0x100000000 | 5) & 0xffffffff'), '66 b8 78 56 34 12 66 bb 05 00 00 00', 'smaller results from big values');
  });
});

describe('dup inside strings', () => {
  it("doesn't take a string with 'dup' in it for `count dup value` (db ' duplicate')", () => {
    const { assemble: asm } = { assemble };
    for (const [src, hex] of [["db ' duplicate'", '206475706c6963617465'], ["db 'a dup b', 2 dup (7)", '612064757020620707'], ['db 3 dup 1', '010101']]) {
      const r = asm(src, { syntax: 'nasm' });
      assert.deepEqual(r.errors, [], src);
      assert.equal(Buffer.from(r.bytes).toString('hex'), hex, src);
    }
  });
});
