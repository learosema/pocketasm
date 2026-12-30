import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { ok, hex, skipUnless, reference, FASM } from './helpers.mjs';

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

    it('the size of a far pointer in memory: NASM names the offset, FASM the whole pointer', () => {
      const bytes = (line, syntax, bits = 16) => hex(ok(`${syntax === 'nasm' ? 'bits ' : 'use'}${bits}\n${line}`, { syntax }));
      for (const line of ['jmp dword far [bx]', 'jmp far dword [bx]']) assert.equal(bytes(line, 'nasm'), '66 ff 2f', '16:32');
      for (const line of ['jmp far [bx]', 'jmp word far [bx]']) assert.equal(bytes(line, 'nasm'), 'ff 2f', '16:16');
      assert.equal(bytes('jmp dword [bx]', 'nasm'), '66 ff 27', 'near');
      assert.equal(bytes('call dword far [ebx]', 'nasm', 32), 'ff 1b');
      assert.equal(bytes('call word far [ebx]', 'nasm', 32), '66 ff 1b');
      for (const line of ['jmp far dword [bx]', 'jmp dword [bx]', 'jmp far [bx]']) assert.equal(bytes(line, 'fasm'), 'ff 2f', '16:16');
      for (const line of ['jmp pword [bx]', 'jmp fword [bx]', 'jmp far pword [bx]']) assert.equal(bytes(line, 'fasm'), '66 ff 2f', '16:32');
      assert.equal(bytes('jmp pword [ebx]', 'fasm', 32), 'ff 2b');
      assert.equal(bytes('jmp pword 8:100h', 'fasm'), '66 ea 00 01 00 00 08 00');
      for (const line of ['jmp dword far [bx]', 'jmp far word [bx]']) assert.match(assemble(line).errors[0].msg, /far dword.*16-bit.*far pword.*32-bit/, 'as in fasm, an error');
      assert.equal(bytes('jmp dword 8:100h', 'fasm'), 'ea 00 01 08 00', '16:16');
      assert.equal(bytes('jmp dword 8:100h', 'nasm'), '66 ea 00 01 00 00 08 00', '16:32');
      for (const line of ['jmp dword 8:12345h', 'jmp 8:10000h']) assert.match(assemble(line).errors[0].msg, /doesn't fit into 16 bits: 'jmp pword/);
      for (const line of ['jmp word 8:100h', 'jmp dword far 8:100h', 'jmp near 8:100h', 'jmp qword 8:100h']) assert.match(assemble(line).errors[0].msg, /dword seg:offset.*pword seg:offset/);
      assert.ok(assemble('mov pword [bx], ax').errors.length);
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

  describe('padding and counts', () => {
    const run = (src, syntax = 'nasm') => { const r = assemble('org 100h\n' + src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
    const PADDED = ' db 1\n align 4\n db 2\nx: alignb 4\n db 3\n align 4, db 7\n db 4\n align 4, nop\n db 5';
    it('align fills with nop, alignb with 0, or with the byte that is given', () => {
      assert.equal(run(PADDED), '01909090' + '02000000' + '03070707' + '04909090' + '05');
      assert.equal(run(nasmToFasm(PADDED), 'fasm'), run(PADDED));
    });
    it('padding: the same bytes as nasm, and as fasm after the conversion', { skip: skipUnless('nasm', ['-v']) || skipUnless(FASM) }, () => {
      assert.equal(reference('nasm', ['-f', 'bin', '-o'], PADDED), run(PADDED));
      assert.equal(reference(FASM, [], nasmToFasm(PADDED)), run(PADDED));
    });
    it('a count may depend on what comes after it if that settles; one that keeps growing is an error, quickly', () => {
      assert.equal(run(' times b - a inc ax\na: nop\n nop\nb:'), '40409090');
      assert.equal(run(' times 3 db b - a dup 1\na: nop\n nop\nb:', 'fasm'), '010101010101' + '9090');
      const t = Date.now();
      for (const [src, syntax] of [[' times m inc ax\n times m inc ax\nm: nop'], [' times m db 1\nm:'], [' resb m\nm:'], [' times 2 db m dup 1\nm: nop', 'fasm'], [' rb m\nm: nop', 'fasm']]) assert.match(run(src, syntax), /^2: the count 'm' depends on what comes after it and never settles/, src);
      assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
    });
  });

  describe('macros and prefixes', () => {
    const hexOf = (src, syntax = 'nasm') => { const r = assemble(src + '\n', { syntax }); assert.deepEqual(r.errors, [], src); return Buffer.from(r.bytes).toString('hex'); };
    const error = (src, syntax = 'nasm') => { const r = assemble(src + '\n', { syntax }); assert.equal(r.ok, false, src); return `${r.errors[0].line}: ${r.errors[0].msg}`; };
    // [NASM source, bytes]: also compared with nasm where it's installed, and converted to FASM with fasm
    const NASM_MACROS = [
      ['%macro m 1+\n db %1\n%endmacro\n m 1,2,3\n m 4', '01020304'],
      ['%macro m 2+ ; first, rest\n db %1\n dw %2\n%endmacro\n m 1, ",x" , 3\n m 1,2', '012c780300' + '010200'],
      ['%macro a 1+\n db %1\n%endmacro\n%macro b 1+\n a 9,%1\n%endmacro\n b 1,2', '090102'],
      ['%macro m 1-3 7, "x,y"\n db %1,%2,%3\n%endmacro\n m 1\n m 1,2\n m 1,2,3', '0107782c79' + '0102782c79' + '010203'],
      ['%macro m 1-2+ 7\n db %1,%2\n%endmacro\n m 1\n m 1,2,3', '0107010203'],
      ['%macro m 1-*\n db %1,%2\n%endmacro\n m 1,2,3', '0102'],
    ];
    it('NASM: + takes the rest of the line, default values, any number of parameters', () => {
      for (const [src, hex] of NASM_MACROS) {
        assert.equal(hexOf(src), hex, src);
        assert.equal(hexOf(nasmToFasm(src), 'fasm'), hex, 'as FASM: ' + src);
      }
    });
    it('the same bytes as nasm', { skip: skipUnless('nasm', ['-v']) }, () => {
      for (const [src, hex] of NASM_MACROS) assert.equal(reference('nasm', ['-f', 'bin', '-o'], src), hex, src);
    });
    it('the same bytes as fasm', { skip: skipUnless(FASM) }, () => {
      for (const [src, hex] of NASM_MACROS) assert.equal(reference(FASM, [], nasmToFasm(src)), hex, nasmToFasm(src));
      const own = 'macro m a*, b& {\n db a\n dw b\n}\n m 1,2,3\n m 4,5';
      assert.equal(hexOf(own, 'fasm'), '0102000300' + '040500');
      assert.equal(reference(FASM, [], own), hexOf(own, 'fasm'));
    });
    // [syntax, source, bytes]: names in quotes stay, whatever a constant or a parameter is called
    const IN_TEXT = [
      ['nasm', "%define a 1\n db 'a b', \"a\", a", '612062' + '61' + '01'],
      ['nasm', "%define q 'x y'\n db q, 'q'", '782079' + '71'],
      ['nasm', '%define here $-$$\n db 1, here', '0100'],
      ['nasm', "%macro m 1\n db \"%1\", '%%a', %1\n%endmacro\n m 3", '2531' + '252561' + '03'],
      ['fasm', "a equ 1\n db 'a b', a", '612062' + '01'],
      ['fasm', "macro m a {\n db \"it's a\", a\n}\n m 3", '697427732061' + '03'],
    ];
    it('constants and parameters are not replaced inside text', () => {
      for (const [syntax, src, hex] of IN_TEXT) assert.equal(hexOf(src, syntax), hex, src);
      assert.equal(hexOf(nasmToFasm(IN_TEXT[3][1]), 'fasm'), IN_TEXT[3][2]);
    });
    it('constants, parameters and text: the same bytes as nasm and fasm', { skip: skipUnless('nasm', ['-v']) || skipUnless(FASM) }, () => {
      for (const [syntax, src, hex] of IN_TEXT) assert.equal(syntax === 'nasm' ? reference('nasm', ['-f', 'bin', '-o'], src) : reference(FASM, [], src), hex, src);
    });
    it('another number of parameters is an error on its line, not silently something else', () => {
      assert.equal(error('%macro m 1\n db %1\n%endmacro\n m 1,2,3'), "4: macro 'm' takes 1 parameter, not 3");
      assert.equal(error('%macro m 2\n db %1\n%endmacro\n nop\n m 1'), "5: macro 'm' takes 2 parameters, not 1");
      assert.equal(error('%macro m 1-2\n db %1\n%endmacro\n m'), "4: macro 'm' takes 1 to 2 parameters, not 0");
      assert.equal(error('%macro m 0\n nop\n%endmacro\n m 1'), "4: macro 'm' takes no parameters");
      assert.equal(error('macro m a {\n db a\n}\n m 1,2', 'fasm'), "4: macro 'm' takes at most 1 parameter, not 2");
      assert.equal(error('macro m a*, b {\n db 1\n}\n m ,2', 'fasm'), "4: macro 'm' needs its parameter 'a'");
      assert.equal(error('macro m a {\n m a\n}\n nop\n m 1', 'fasm'), "5: unknown instruction 'm'");
    });
    it('NASM: a macro\'s lines are like any others: they define constants and macros, reserve space, have their own labels', { skip: skipUnless('nasm', ['-v']) }, () => {
      for (const src of [
        '%macro m 1\n%define q %1\n db q\n%endmacro\n m 3\n db q',
        '%macro m 0\n%macro n 0\n nop\n%endmacro\n n\n%endmacro\n m\n n',
        '%macro m 1\n resb 2\nx%1: dw x%1\n%endmacro\n m 1\n m 2',
        '%macro m 1\n times %1 db 5\n times 2 nop\nv%1 equ %1\n db v%1\n%endmacro\n m 3\n m 4',
        '%macro m 1\n.l: jmp .l\n%%x: jmp %%x\n db %1\n%endmacro\na: m 1\nb: m 2',
      ]) assert.equal(hexOf('org 100h\n' + src), reference('nasm', ['-f', 'bin', '-o'], 'org 100h\n' + src), src);
    });
    it('NASM: a macro named like an instruction leaves the instruction alone', () => {
      assert.equal(hexOf('%macro push 2\n push %1\n push %2\n%endmacro\n push ax, bx\n push cx'), '505351');
    });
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
