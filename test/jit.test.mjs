// The JIT (js/core/jit/, Machine::jitLoop): every program runs twice, with the JIT off and on, for the same number of
// instructions; the machines must end in exactly the same state (registers, flags, IP, segments, the first megabyte,
// the instruction count). Plus the cases compiled code has to get right on its own: code that writes into compiled
// code (itself, the interpreter, DOS), word accesses that wrap, timer interrupts in the middle of compiled loops,
// breakpoints (the debugger never runs compiled code).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { lines } from './instr_lines.mjs';
import { decode } from '../js/core/jit/x86.js';
import { Jit } from '../js/core/jit/jit.js';

const build = (src) => {
  const r = assemble(src, { syntax: 'nasm' });
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
  return r;
};

/** Runs `src` with the JIT off and on (in slices of `slice` instructions, like the app's frames); fpu: compares the FPU after every slice. */
function twin(src, { budget = 3e6, slice = 20000, ipf, setup, fpu = false } = {}) {
  const r = typeof src === 'string' ? build(src) : src;
  const trace = [];
  const make = (jit) => {
    const m = new Machine();
    let n = 0;
    setup?.(m);
    m.load(r.bytes, r.org);
    if (ipf) m.ipf = ipf;
    m.jitEnabled = jit;
    let left = budget;
    while (left > 0 && !m.x.pa_get_exited()) {
      const ic = m.cpu.icount, res = m.run(Math.min(left, slice));
      left -= m.cpu.icount - ic;
      if (fpu) {
        const s = JSON.stringify([m.cpu.icount, m.cpu.ip, fpuState(m)]);
        if (jit) assert.equal(s, trace[n++], `slice ${n}`); else trace.push(s);
      }
      if (res === 'error' || res === 'halt' || m.cpu.icount === ic) break;
    }
    return m;
  };
  const a = make(false), b = make(true);
  assert.deepEqual(state(b), state(a));
  return { a, b, stats: b.jitStats() };
}

function state(m) {
  const mem = m.mem;
  let digest = 0;
  for (let i = 0; i < 0x100000; i++) digest = (Math.imul(digest, 31) + mem[i]) | 0;
  for (let p = 0; p < 4; p++) { const pl = new Uint8Array(m.x.memory.buffer, m.x.pa_vga_plane(p), 0x10000); for (let i = 0; i < 0x10000; i++) digest = (Math.imul(digest, 31) + pl[i]) | 0; }
  return { r: [...m.cpu.r].map((v) => v.toString(16)), s: [...m.cpu.s], ip: m.cpu.ip.toString(16), fl: m.cpu.fl.toString(16),
    icount: m.cpu.icount, exited: m.x.pa_get_exited(), error: m.cpu.error, digest, fpu: fpuState(m) };
}

/** The FPU: the registers' bits by physical number, status, control and tag word, what fstenv stores, mmRaw. */
function fpuState(m) {
  const buf = m.x.memory.buffer, l = new Uint32Array(buf, m.x.pa_jit_layout(), 30);
  const w16 = (i) => new Uint16Array(buf, l[i], 1)[0].toString(16), w32 = (i) => new Uint32Array(buf, l[i], 1)[0].toString(16);
  return { st: [...new BigUint64Array(buf, l[20], 8)].map((v) => v.toString(16)), cw: w16(21), sw: w16(22), tw: w16(23), fop: w16(24), fip: w32(25), fdp: w32(26),
    raw: [...new Uint8Array(buf, l[27], 8)], used: new Uint8Array(buf, l[29], 1)[0] };
}

const word = (m, lin) => m.mem[lin] | (m.mem[lin + 1] << 8);
const exit = 'mov ax, 4c00h\n int 21h\n';

describe('JIT', () => {
  it('is off by default, and compiles hot loops when on', () => {
    const src = `org 100h\n xor ax, ax\n mov cx, 5000\nl: add ax, cx\n loop l\n mov [res], ax\n ${exit} res dw 0`;
    const { a, b, stats } = twin(src);
    assert.equal(a.jitStats().compiled, 0);
    assert.ok(stats.compiled >= 1 && stats.ran > 4000, JSON.stringify(stats));
    assert.equal(word(b, (b.x.pa_get_load_seg() << 4) + 0x100 + build(src).bytes.length - 2), (5000 * 5001 / 2) & 0xffff);
  });

  describe('CPU-bound programs give the interpreter\'s exact state', () => {
    const progs = {
      mandel: `org 100h
        xor di, di
        mov word [y], -100
yl:     mov word [x], -160
xl:     mov ax, [x]
        mov [cr], ax
        mov ax, [y]
        mov [ci], ax
        xor si, si
        xor bx, bx
        mov cx, 16
il:     mov ax, si
        imul si
        mov bp, ax
        mov ax, bx
        imul bx
        sub bp, ax
        sar bp, 1
        mov ax, si
        imul bx
        shl ax, 1
        add ax, [ci]
        mov bx, ax
        mov si, bp
        add si, [cr]
        mov ax, si
        or ax, bx
        test ah, 0f0h
        jnz out
        loop il
out:    mov [buf + di], cl
        inc di
        and di, 1023
        inc word [x]
        cmp word [x], 160
        jl xl
        inc word [y]
        cmp word [y], 100
        jl yl
        ${exit}
x dw 0
y dw 0
cr dw 0
ci dw 0
buf: times 1024 db 0`,
      sort: `org 100h
        mov cx, 300
        mov di, arr
        mov ax, 12345
fill:   imul ax, ax, 25173
        add ax, 13849
        mov [di], ax
        add di, 2
        loop fill
again:  mov si, arr
        mov cx, 299
        xor dx, dx
pass:   call cmpswap
        add si, 2
        loop pass
        test dx, dx
        jnz again
        ${exit}
cmpswap: mov ax, [si]
        mov bx, [si + 2]
        cmp ax, bx
        jle .ok
        mov [si], bx
        mov [si + 2], ax
        inc dx
.ok:    ret
arr: times 300 dw 0`,
      interp: `org 100h
        mov bx, 0
run:    mov si, code
next:   lodsb
        xor ah, ah
        mov bx, ax
        shl bx, 1
        jmp [table + bx]
op0:    inc dx
        jmp next
op1:    add dx, 7
        jmp next
op2:    xor dx, 5aa5h
        jmp next
op3:    dec word [count]
        jnz run
        ${exit}
table dw op0, op1, op2, op3
code db 0, 1, 2, 1, 0, 0, 2, 1, 3
count dw 3000`,
      stack: `org 100h
        mov cx, 4000
l:      push cx
        push ax
        mov ax, cx
        call f
        pop ax
        add ax, dx
        pop cx
        loop l
        ${exit}
f:      push bp
        mov bp, sp
        mov dx, [bp + 2]
        shr dx, 3
        xor dx, ax
        pop bp
        ret`,
      strings: `org 100h
        mov cx, 3000
l:      mov si, src
        mov di, dst
        lodsw
        stosw
        lodsb
        stosb
        std
        lodsb
        cld
        inc word [src]
        loop l
        ${exit}
src dw 1234h, 5678h
dst dw 0, 0`,
    };
    for (const [name, src] of Object.entries(progs)) {
      it(name, () => {
        const { stats } = twin(src, { budget: 4e6 });
        assert.ok(stats.ran > 0, JSON.stringify(stats));
      });
    }
  });

  describe('code that writes into compiled code', () => {
    it('a loop that patches its own immediate (compiled code writes into itself)', () => {
      const src = `org 100h
        mov word [sum], 0
        mov cx, 1000
l:
patch:  mov ax, 0
        add [sum], ax
        inc word [patch + 1]
        loop l
        ${exit}
sum dw 0`;
      const r = build(src);
      const { b, stats } = twin(r);
      assert.equal(word(b, (b.x.pa_get_load_seg() << 4) + 0x100 + r.bytes.length - 2), (999 * 1000 / 2) & 0xffff);
      assert.ok(stats.dropped > 0, JSON.stringify(stats));
    });

    it('rep movsb (the interpreter) over a compiled loop', () => {
      const src = `org 100h
        call work
        mov [r1], ax
        mov si, newop
        mov di, op
        mov cx, 3
        rep movsb
        call work
        mov [r2], ax
        mov byte [op], 05h  ; and back with a plain mov
        call work
        mov [r3], ax
        ${exit}
work:   mov cx, 200
        xor ax, ax
w:
op:     db 05h, 3, 0        ; add ax, 3 (the long form: the test patches its opcode byte)
        loop w
        ret
newop:  db 2dh, 3, 0        ; sub ax, 3
r1 dw 0
r2 dw 0
r3 dw 0`;
      const r = build(src);
      const { b, stats } = twin(r);
      const end = (b.x.pa_get_load_seg() << 4) + 0x100 + r.bytes.length;
      assert.deepEqual([word(b, end - 6), word(b, end - 4), word(b, end - 2)], [600, -600 & 0xffff, 600]);
      assert.ok(stats.dropped >= 2, JSON.stringify(stats));
    });

    it('a DOS file read over a compiled loop', () => {
      const src = `org 100h
        call work
        mov [r1], ax
        mov ax, 3d00h
        mov dx, fname
        int 21h
        mov bx, ax
        mov ah, 3fh
        mov cx, 3
        mov dx, op
        int 21h
        call work
        mov [r2], ax
        ${exit}
work:   mov cx, 200
        xor ax, ax
w:
op:     db 05h, 3, 0        ; add ax, 3
        loop w
        ret
fname db 'SUB.BIN', 0
r1 dw 0
r2 dw 0`;
      const r = build(src);
      const { b } = twin(r, { setup: (m) => m.dos.drives.C.put('SUB.BIN', new Uint8Array([0x2d, 3, 0])) });
      const end = (b.x.pa_get_load_seg() << 4) + 0x100 + r.bytes.length;
      assert.deepEqual([word(b, end - 4), word(b, end - 2)], [600, -600 & 0xffff]);
    });

    it('a compiled rep movs / rep stos over several compiled routines throws all of them away (code loaded in parts)', () => {
      for (const [name, copy] of Object.entries({
        movsb: 'mov cx, len\n rep movsb', movsw: 'mov cx, len / 2\n rep movsw', movsd: 'mov cx, len / 4\n rep movsd',
        backwards: 'add si, len - 2\n add di, len - 2\n std\n mov cx, len / 2\n rep movsw\n cld',
        stosb: 'mov cx, len\n rep movsb\n mov di, place + 1\n mov al, 7\n mov cx, 2\n rep stosb',
      })) {
        const { b, stats } = twin(`org 100h
        mov bp, 400
again:  mov si, one
        test bp, 40h            ; the other version, every 64 rounds
        jz .copy
        mov si, two
.copy:  mov di, place
        ${copy}
        mov cx, 60
.run:   call [f1]
        call [f2]
        call [f3]
        loop .run
        dec bp
        jnz again
        mov [sum], dx
        ${exit}
f1 dw place
f2 dw place + 16
f3 dw place + 32
one:    add dx, 1111h
        ret
        times one + 16 - $ db 0
        xor dx, 2222h
        ret
        times one + 32 - $ db 0
        add dx, 3333h
        ret
        times one + 48 - $ db 0
two:    sub dx, 0123h
        ret
        times two + 16 - $ db 0
        add dx, 4567h
        ret
        times two + 32 - $ db 0
        xor dx, 89ABh
        ret
        times two + 48 - $ db 0
len equ 48
sum dw 0
place:  times 48 db 0C3h`, { budget: 3e6 });
        assert.ok(b.x.pa_get_exited(), name);
        assert.ok(stats.ran > b.cpu.icount * 0.5 && stats.dropped > 6, `${name} ${JSON.stringify(stats)}`);
      }
    });

    it('pusha over two compiled routines throws both away', () => {
      twin(`org 100h
        cli
        mov word [n], 500
again:  mov dx, 05h             ; at place + 10: add ax, imm16 / ret
        mov dh, [n + 1]
        mov cx, 0C300h
        mov di, 05h             ; at place: the same with another number
        mov si, 0C300h
        mov al, [n]
        shr al, 4
        mov dh, al
        mov bx, dx
        xchg bx, di
        mov [old_sp], sp
        mov sp, place + 16
        pusha
        mov sp, [old_sp]
        mov cx, 60
.run:   call [f1]
        call [f2]
        loop .run
        add [sum], ax
        dec word [n]
        jnz again
        ${exit}
f1 dw place + 10
f2 dw place
n dw 0
sum dw 0
old_sp dw 0
        align 16
place:  times 16 db 0C3h`, { budget: 3e6 });
    });

    it('stosb and push into compiled code end the region right after the write', () => {
      const src = `org 100h
        mov cx, 300
l:      mov di, tgt
        mov al, [val]
        stosb
        mov sp, tgt + 4
        push ax
        mov sp, 0fffeh
tgt:    nop
        nop
        nop
        nop
        inc byte [val]
        and byte [val], 1
        or byte [val], 90h
        loop l
        ${exit}
val db 90h`;
      twin(src);
    });
  });

  it('words at offset FFFFh wrap inside the segment, at FFFFFh around the first megabyte', () => {
    const src = `org 100h
        mov ax, 5000h
        mov es, ax
        mov ax, 0ffffh
        mov ds, ax
        mov cx, 500
l:      mov bx, 0ffffh
        mov word [es:bx], cx
        mov dx, [es:bx]
        add bp, dx          ; (keeps every value read)
        add [es:bx], dx
        mov bx, 000fh
        mov si, [bx]
        add di, si
        loop l
        push cs
        pop ds
        ${exit}`;
    const { b } = twin(src);
    assert.equal(b.mem[0x5ffff] | (b.mem[0x50000] << 8), 2);
  });

  it('timer interrupts arrive at the same instruction as in the interpreter', () => {
    const src = `org 100h
        mov ax, 2508h
        mov dx, tick
        int 21h
        xor ax, ax
        xor bx, bx
        mov si, 30000
outer:  mov cx, 100
l:      add ax, [ticks]
        xor bx, ax
        loop l
        dec si
        jnz outer
        ${exit}
tick:   inc word [cs:ticks]
        push ax
        mov al, 20h
        out 20h, al
        pop ax
        iret
ticks dw 0`;
    const { b, stats } = twin(src, { budget: 8e6, ipf: 20000 });
    assert.ok(word(b, (b.x.pa_get_load_seg() << 4) + 0x100 + build(src).bytes.length - 2) > 50);
    assert.ok(stats.ran > 1e6, JSON.stringify(stats));
  });

  it('a breakpoint inside a compiled loop stops there (the debugger runs the interpreter)', () => {
    const src = `org 100h
        xor ax, ax
        mov cx, 0
l:      add ax, cx
brk:    inc ax
        loop l
        jmp l`;
    const r = build(src);
    const m = new Machine();
    m.load(r.bytes, r.org);
    m.jitEnabled = true;
    m.run(200000);
    assert.ok(m.jitStats().ran > 0);
    const at = (m.x.pa_get_load_seg() << 4) + 0x100 + 7;
    m.breakpoints.add(at);
    assert.equal(m.run(200000), 'breakpoint');
    assert.equal(m.cpu.linIP(), at);
  });

  it('deferred compiling (the app): hot code waits for jitDrain, then runs compiled, with the same results', () => {
    const r = build(`org 100h\n xor ax, ax\n mov si, 300\nl2: mov cx, 1000\nl: add ax, cx\n xor bx, ax\n loop l\n dec si\n jnz l2\n ${exit}`);
    const make = (jit) => { const m = new Machine(); m.load(r.bytes, r.org); m.jitEnabled = jit; m.jitDeferred = true; return m; };
    const a = make(false), b = make(true);
    for (const m of [a, b]) for (let i = 0; i < 40 && !m.x.pa_get_exited(); i++) { m.run(20000); m.jitDrain(10); }
    assert.equal(b.jitStats().compiled > 0 && b.jitStats().ran > 100000, true, JSON.stringify(b.jitStats()));
    assert.deepEqual(state(b), state(a));
  });

  it('a saved state restores without compiled code; the JIT stays on', () => {
    const src = `org 100h\n mov cx, 0\nl: add ax, cx\n loop l\n jmp l`;
    const r = build(src);
    const m = new Machine();
    m.load(r.bytes, r.org);
    m.jitEnabled = true;
    m.run(100000);
    const s = m.saveState();
    m.run(100000);
    m.loadState(s);
    assert.ok(m.jitEnabled);
    assert.equal(m.jit.regions.size, 0);
    const n = m.jitStats().compiled;
    m.run(100000);
    assert.ok(m.jitStats().compiled > n);
  });

  it('the instruction lines of the assembler tests (16- and 32-bit operands, in hot loops) give the interpreter\'s exact state', () => {
    // left out: control flow (it would leave the loops), I/O, system instructions; divisions last (a divide error
    // stops the machine, the rest of that batch doesn't run)
    const skip = /^(j|call|ret|int|iret|hlt|loop|into|bound|sysenter|sysexit|syscall|ud|lgdt|lidt|lldt|ltr|sgdt|sidt|lmsw|clts|invd|wbinvd|invlpg|rsm|wrmsr|rdmsr|in |out |ins|outs)|\b(cr\d|dr\d|tr\d)\b|far/;
    // integer lines (the JIT compiles them) first, then the rest (FPU, MMX, SSE: they end the region)
    const compiled = (l) => { const r = assemble(`bits 16\norg 100h\n${l}\n`, { syntax: 'nasm' }); return r.errors.length ? -1 : decode((o) => r.bytes[o - 0x100] ?? 0x90, 0x100).op !== 'exit' ? 1 : 0; };
    const kinds = new Map([...lines].filter((l) => !skip.test(l)).map((l) => [l, compiled(l)]));
    const ints = [...kinds].filter(([, k]) => k === 1).map(([l]) => l), rest = [...kinds].filter(([, k]) => k === 0).map(([l]) => l);
    const byDiv = (a, b) => /^i?div/.test(a) - /^i?div/.test(b);
    ints.sort(byDiv);
    const ok = [...ints, ...rest];
    assert.ok(ints.length > 8000, String(ints.length));
    let ran = 0, all = 0;
    for (let i = 0; i < ok.length; i += 60) {
      const batch = ok.slice(i, i + 60);
      const src = `bits 16\norg 100h
        mov word [cs:count], 1000
top:    mov ax, cs
        mov ds, ax
        mov es, ax
        mov fs, ax
        mov gs, ax
        mov ss, ax
        mov sp, 0fff0h
        mov eax, 12345678h + ${i}
        mov ebx, 4000h
        mov ecx, 8f00fh
        mov edx, 8001h
        mov esi, 100h
        mov edi, 2000h
        mov ebp, 3000h
${batch.join('\n')}
        dec word [cs:count]
        jnz top
        mov ax, cs
        mov ds, ax
        ${exit}
count dw 0`;
      const r = assemble(src, { syntax: 'nasm' });
      if (r.errors.length) continue;
      try { const t = twin(r, { budget: 1e6 }); if (i + 60 <= ints.length) { ran += t.stats.ran; all += t.b.cpu.icount; } } catch (err) { err.message = `lines ${i}..${i + 59}:\n${batch.join('\n')}\n${err.message}`; throw err; }
    }
    // (~50%: each batch is one long block, so before every event (at least every 256 instructions) the interpreter
    // runs the rest of the budget that doesn't fit a whole block; some batches overwrite their own loop or divide by 0)
    assert.ok(ran > all * 0.4, `integer lines: ${ran} of ${all} instructions compiled`);
  });

  describe('the FPU', () => {
    /** A loop around `body` (`n` rounds), with some operands. */
    const loop = (body, { n = 3000, init = 'fninit', data = '' } = {}) => `org 100h
        ${init}
        mov cx, ${n}
l:      ${body}
        dec cx
        jnz l
        ${exit}
align 8
a dq 1.25
b dq -3.5
f dd 0.75
i dw -7
j dd 100000
q dq 1234567890123
cw dw 0
out: times 64 db 0
${data}`;
    const compiled = (src, share = 0.6, opts = { budget: 1e6 }) => {
      const t = twin(src, { slice: 997, fpu: true, ...opts });
      assert.ok(t.stats.ran > t.b.cpu.icount * share, JSON.stringify(t.stats) + ' of ' + t.b.cpu.icount);
      return t;
    };

    it('a Mandelbrot with fcom, fnstsw ax, sahf runs compiled', () => {
      compiled(`org 100h
        mov word [y], -50
yl:     mov word [x], -80
xl:     fninit
        fild word [x]
        fmul dword [scale]
        fild word [y]
        fmul dword [scale]
        fldz
        fldz                    ; zy zx cy cx
        mov cx, 64
il:     fld st1
        fmul st0, st2
        fld st1
        fmul st0, st2
        fsubp st1, st0
        fadd st0, st4           ; the new zx
        fxch st2
        fmulp st1, st0
        fadd st0, st0
        fadd st0, st2           ; the new zy
        fld st1
        fabs
        fcomp dword [four]
        fnstsw ax
        sahf
        ja done
        loop il
done:   add [sum], cx
        fstp st0
        fstp st0
        fstp st0
        fistp word [last]
        inc word [x]
        cmp word [x], 80
        jl xl
        inc word [y]
        cmp word [y], 50
        jl yl
        ${exit}
scale dd 0.025
four dd 4.0
x dw 0
y dw 0
sum dw 0
last dw 0`, 0.6, { budget: 2e6 });
    });

    it('every kind of instruction', () => {
      const all = `fld qword [a]
        fld dword [f]
        fild word [i]
        fild dword [j]
        fild qword [q]
        faddp st1, st0
        fsub qword [b]
        fsubr dword [f]
        fidiv word [i]
        fidivr dword [j]
        fimul word [i]
        fdivrp st1, st0
        fxch st2
        fchs
        fst qword [out]
        fst dword [out + 8]
        fist word [out + 12]
        fist dword [out + 16]
        fld st0
        fistp qword [out + 24]
        fabs
        fsqrt
        frndint
        fcom st1
        fnstsw ax
        fnstsw [out + 32]
        ftst
        fcomi st0, st1
        fcmovb st0, st1
        fcmovnbe st0, st2
        fucomi st0, st2
        pushf
        pop dx
        add [out + 34], dx
        fst st2
        fnclex
        ficomp word [i]
        fldpi
        fldl2e
        fcompp
        fwait
        fnop
        ffree st1
        fincstp
        fdecstp
        fstp qword [out + 40]
        fincstp`;
      compiled(loop(all), 0.5, { budget: 5e5 });
    });

    it('rounding control: fldcw, fist, frndint, fisttp', () => {
      compiled(loop(`fnstcw [cw]
        mov ax, cx
        and ax, 3
        shl ax, 10
        or ax, 37fh
        mov [out], ax
        fldcw [out]
        mov [i], cx
        fild word [i]
        fdiv dword [f]
        fmul qword [b]
        fist word [out + 2]
        fld st0
        frndint
        fadd qword [out + 8]
        fstp qword [out + 8]
        fld st0
        db 0dbh, 0eh            ; fisttp dword [out + 16]
        dw out + 16
        fistp dword [out + 20]
        mov eax, [out + 16]
        xor [out + 24], eax
        fldcw [cw]`), 0.5);
    });

    it('fpatan and fcos run compiled, with the interpreter\'s bits', () => {
      // angles and radii that go round all four quadrants; C2 is set before fcos (by fxam of a normal number), which clears it
      compiled(loop(`fild word [n]
        fmul dword [f]
        fld st0
        fmul dword [f]
        fpatan
        fst qword [out]
        fxam                    ; not compiled: the jump leads back into compiled code
        jmp short $ + 22
        times 20 nop
        fcos
        fnstsw ax
        add [out + 16], ax
        fstp qword [out + 8]
        mov eax, [out]
        add [out + 24], eax
        mov eax, [out + 8]
        add [out + 28], eax
        inc word [n]`, { data: 'n dw -1500' }), 0.8);
    });

    it('rare cases go through the interpreter: stack faults, NaN, dividing by 0, overflow', () => {
      // (what follows a rare case is interpreted up to the next longer jump, which goes back into compiled code)
      const bodies = {
        overflow: 'fld1\n fld qword [a]\n fadd st0, st1',
        underflow: 'fld1\n fadd st0, st3\n fstp st0\n fstp st0',
        'empty register': 'fld1\n fld1\n ffree st1\n fmul st0, st1\n fcompp',
        zero: 'fldz\n fld qword [a]\n fdiv st0, st1\n fstp qword [out]\n fdiv st0, st0\n fstp dword [out + 8]',
        inf: 'fld1\n fldz\n fdivp st1, st0\n jmp short $ + 22\n times 20 nop\n fld st0\n fadd qword [a]\n fst dword [out]\n fsub st0, st1\n fcompp',
        'inf - inf': 'fld1\n fldz\n fdivp st1, st0\n jmp short $ + 22\n times 20 nop\n fld st0\n fsub st0, st1\n fstp st0\n fstp st0', // (a compare would set IE too)
        nan: 'fld dword [nan]\n jmp short $ + 22\n times 20 nop\n fadd qword [a]\n jmp short $ + 22\n times 20 nop\n fcom qword [a]\n fnstsw ax\n add [out + 8], ax\n jmp short $ + 22\n times 20 nop\n fchs\n fstp qword [out]\n fld qword [snan]\n fst qword [out + 16]\n fxch st0\n fstp st0',
        'fist range': 'fild dword [j]\n fist word [out]\n fmul qword [q]\n fist dword [out + 4]\n fmul st0, st0\n fistp qword [out + 8]',
        'float range': 'fild qword [q]\n fmul st0, st0\n fmul st0, st0\n fst dword [out]\n fstp qword [out + 8]',
        'negative root': 'fld qword [b]\n fsqrt\n fstp qword [out]',
        'fcos out of range': 'fild qword [q]\n fmul st0, st0\n fcos\n fnstsw ax\n add [out], ax\n fstp qword [out + 8]',
        'fpatan and fcos of infinity and NaN': 'fld1\n fldz\n fdivp st1, st0\n jmp short $ + 22\n times 20 nop\n fld st0\n fcos\n fpatan\n fstp qword [out]\n fld dword [nan]\n jmp short $ + 22\n times 20 nop\n fld1\n fpatan\n fcos\n fstp qword [out + 8]',
        'fpatan of an empty register': 'fld1\n fpatan\n fstp st0\n fcos',
        'the environment': 'fld qword [a]\n fmul dword [f]\n fnstenv [out]\n fldenv [out]\n fnstsw ax\n fadd qword [b]\n fnsave [out]\n frstor [out]\n fstp st0',
        '80 bits': 'fld tword [t]\n fld st0\n fstp tword [out]\n fadd qword [a]\n fxch st0\n fstp tword [out + 10]\n fld tword [t]\n fstp st0',
        'C1 set before': 'fld1\n fxam\n fchs\n fxam\n jmp short $ + 22\n times 20 nop\n fchs\n fnstsw ax\n add [out], ax\n fxam\n jmp short $ + 22\n times 20 nop\n fadd qword [a]\n fnstsw ax\n add [out + 2], ax\n fstp st0',
        'exact 80 bits, then overwritten': 'fld tword [t]\n jmp short $ + 22\n times 20 nop\n fadd qword [a]\n fstp tword [out]\n fld tword [t]\n fld1\n jmp short $ + 22\n times 20 nop\n fcmovb st0, st1\n fxch st1\n fstp tword [out + 10]\n fstp st0',
        'MMX between': 'fld1\n fstp qword [out]\n movq mm1, [a]\n paddw mm1, [b]\n movq [out + 8], mm1\n fadd st0, st1\n emms\n fld1\n fstp st0',
      };
      for (const [name, body] of Object.entries(bodies)) {
        for (const init of ['fninit', 'fninit\n fincstp\n fincstp\n fincstp', '']) {
          try { twin(loop(`fnclex\n ${body}`, { n: 1000, init, data: 'nan dd 7fc12345h\nsnan dq 7ff0000000001234h\nt dt 3.1415926535897932385' }), { budget: 1e5, slice: 997, fpu: true }); } catch (err) { err.message = `${name}: ${err.message}`; throw err; }
        }
      }
    });

    it('CR0.TS: #NM comes at the same instruction', () => {
      compiled(loop(`fld1
        fadd qword [a]
        fstp qword [out]
        test cx, 7
        jnz .on
        mov eax, cr0
        or al, 8
        mov cr0, eax
        jmp .on
        times 20 nop
.on:    fld1
        fstp st0`, { init: `mov ax, 2507h
        mov dx, nm
        int 21h
        fninit`, data: `count dw 0
nm:     inc word [cs:count]
        clts
        iret` }), 0.4);
    });

    it('operands at the end of a segment, in video memory, and stores into compiled code', () => {
      twin(loop(`fld qword [0fffch]
        fadd dword [0fffeh]
        fstp qword [0fffah]
        fild word [0ffffh]
        fistp dword [0fffdh]`), { budget: 1e5, slice: 997, fpu: true });
      twin(loop(`fild word [i]
        fst qword [es:di]
        fadd dword [es:di + 4]
        fistp dword [es:di + 8]
        add di, 12`, { init: 'mov ax, 12h\n int 10h\n mov ax, 0a000h\n mov es, ax\n fninit' }), { budget: 1e5, slice: 997, fpu: true });
      const { stats } = twin(loop(`fild qword [patch]
        fistp qword [patch]
        test cx, 0ffh
        jnz patch
        fild qword [other]
        fild qword [patch]
        fistp qword [other]
        fistp qword [patch]
patch:  add ax, 3
        add bx, 5
        nop
        nop`, { data: 'other: add ax, 9\n sub bx, 1\n nop\n nop' }));
      assert.ok(stats.dropped > 5, JSON.stringify(stats));
    });

    it('random programs', () => {
      let seed = 218;
      const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 12) % n; };
      const pick = (a) => a[rnd(a.length)];
      const mem = () => pick(['qword [a]', 'qword [b]', 'dword [f]', 'qword [out + 8]', 'dword [out + 16]', 'qword [bx + si]', 'dword [ebx + esi * 2 + 4]']);
      const s = () => `st${rnd(4)}`;
      const gens = [
        () => `fld ${mem()}`, () => `fld ${s()}`, () => pick(['fld1', 'fldpi', 'fldl2e', 'fldln2']), () => `fild ${pick(['word [i]', 'dword [j]', 'qword [q]'])}`,
        () => `${pick(['fadd', 'fsub', 'fsubr', 'fmul', 'fdiv', 'fdivr'])} ${pick([mem(), `st0, ${s()}`, `${s()}, st0`])}`,
        () => `${pick(['faddp', 'fsubp', 'fsubrp', 'fmulp', 'fdivp', 'fdivrp'])} st${1 + rnd(3)}, st0`,
        () => `${pick(['fiadd', 'fisub', 'fimul', 'fidiv'])} ${pick(['word [i]', 'dword [j]'])}`,
        () => `fstp ${pick([mem(), s()])}`, () => `fst ${pick([mem(), s()])}`, () => `${pick(['fist', 'fistp'])} ${pick(['word [out + 2]', 'dword [out + 4]'])}`,
        () => `fxch ${s()}`, () => pick(['fchs', 'fabs', 'fabs\n fsqrt', 'frndint', 'ftst', 'fstp st0', 'fstp st0']),
        () => `${pick(['fcom', 'fcomp', 'fucom', 'fucomp'])} ${s()}`, () => `${pick(['fcomi', 'fcomip', 'fucomi', 'fucomip'])} st0, ${s()}\n adc dx, 0`,
        () => 'fnstsw ax\n add dx, ax', () => 'fnstsw ax\n sahf\n adc dx, bp', () => `${pick(['fcmovb', 'fcmovne', 'fcmovbe', 'fcmovnu'])} st0, ${s()}`,
        () => pick(['add bp, dx', 'test dx, 1', 'fincstp', 'fdecstp', `ffree ${s()}`, 'fsin', 'fcos', 'fpatan', 'fpatan', 'fninit', 'fnclex', 'fnclex', 'fxam', 'fld tword [t]', 'fstp tword [out + 32]']),
        () => { const l = `r${rnd(1e9)}`; return `test cl, ${1 << rnd(4)}\n jz ${l}\n ${pick(gens.slice(0, 13))()}\n${l}:`; },
      ];
      let ran = 0, all = 0;
      for (let k = 0; k < 150; k++) {
        const body = Array.from({ length: 6 + rnd(24) }, () => pick(gens)()).join('\n ');
        const src = loop(body, { n: 800, init: 'fninit\n mov bx, out\n mov si, 24\n and ebx, 0ffffh\n and esi, 0ffffh', data: 't dt 3.1415926535897932385' });
        try { const t = twin(src, { budget: 3e4, slice: 499, fpu: true }); ran += t.stats.ran; all += t.b.cpu.icount; } catch (err) { err.message = `program ${k}:\n${body}\n${err.message}`; throw err; }
      }
      assert.ok(ran > all * 0.1, `${ran} of ${all}`);
    });
  });

  describe('J2: the rest of the integer instruction set', () => {
    it('in from the VGA status port (a retrace wait) sees the same time as in the interpreter', () => {
      const src = `org 100h
        mov ax, 13h
        int 10h
        mov dx, 3dah
        mov cx, 40
frame:  in al, dx
        test al, 8
        jz frame
        inc word [frames]
w2:     in al, dx
        test al, 8
        jnz w2
        add [sum], ax
        loop frame
        ${exit}
frames dw 0
sum dw 0`;
      const { stats } = twin(src, { budget: 2e6, ipf: 20000 });
      assert.ok(stats.ran > 100000, JSON.stringify(stats));
    });

    it('far calls and returns between segments, segment loads, lds/les', () => {
      const src = `org 100h
        mov ax, cs
        add ax, 1000h
        mov es, ax
        mov si, sub_start
        xor di, di
        mov cx, sub_end - sub_start
        rep movsb               ; a subroutine in another segment
        mov [farptr + 2], es
        mov cx, 3000
l:      call far [farptr]
        les di, [farptr]
        push es
        pop fs
        mov bx, fs
        add [acc], bx
        lds si, [cs:farptr]
        push cs
        pop ds
        loop l
        ${exit}
farptr dw 0, 0
acc dw 0
sub_start:
        add dx, cx
        rol dx, 3
        adc ax, dx
        retf
sub_end:`;
      const { b, stats } = twin(src, { budget: 2e6 });
      assert.ok(stats.ran > b.cpu.icount * 0.6, JSON.stringify(stats));
    });

    it('rep scas / rep cmps / std string loops, 32-bit operands and addresses', () => {
      const src = `org 100h
        mov cx, 2000
l:      push cx
        mov di, text
        mov cx, 40
        mov al, 'x'
        repne scasb
        mov [found], cx
        mov si, text
        mov di, text2
        mov cx, 20
        repe cmpsb
        mov [diff], cx
        std
        mov esi, text + 39
        mov edi, buf + 39
        mov ecx, 40
        db 67h                ; (a 32-bit address size: ESI, EDI, ECX)
        rep movsb
        cld
        mov eax, [buf]
        add eax, 0x01010101
        imul eax, eax, 3
        mov [text], eax
        movzx ebx, byte [text + 5]
        movsx edx, word [text2]
        shld eax, edx, 5
        shrd ebx, eax, cl
        bt ebx, 3
        bsr ecx, eax
        setc [flag]
        pop cx
        loop l
        ${exit}
text db 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN'
text2 db 'abcdefghijKLMNOPQRSTUVWXYZ0123456789!?.,'
buf: times 40 db 0
found dw 0
diff dw 0
flag db 0`;
      const { stats } = twin(src, { budget: 3e6 });
      assert.ok(stats.ran > 100000, JSON.stringify(stats));
    });

    it('mode X (unchained 256 colours): plane masks, latch copies (write mode 1), reads through read map select', () => {
      const src = `org 100h
        mov ax, 13h
        int 10h
        mov dx, 3c4h
        mov ax, 0604h         ; unchain (chain 4 off)
        out dx, ax
        mov ax, 0a000h
        mov es, ax
        mov cx, 300
frame:  push cx
        mov dx, 3c4h
        mov ax, 0f02h         ; all planes
        out dx, ax
        xor di, di
        mov ax, cx
        mov bx, 800
fill:   stosb
        add al, 3
        dec bx
        jnz fill
        mov ax, 0102h         ; plane 0 only
        out dx, ax
        mov di, 100
        mov al, cl
        mov bx, 200
p0:     xor [es:di], al        ; read (latches) and write one plane
        inc di
        dec bx
        jnz p0
        mov dx, 3ceh
        mov ax, 4105h         ; write mode 1: copy the latches
        out dx, ax
        mov dx, 3c4h
        mov ax, 0f02h
        out dx, ax
        push ds
        push es
        pop ds
        xor si, si
        mov di, 4000h
        mov cx, 400
        rep movsb             ; latch copy, 4 planes at once
        pop ds
        mov dx, 3ceh
        mov ax, 4005h         ; write mode 0
        out dx, ax
        mov ax, 0204h         ; read plane 2
        out dx, ax
        mov si, 4000h
        mov bx, 100
        xor ax, ax
rd:     add al, [es:si]
        adc ah, 0
        inc si
        dec bx
        jnz rd
        add [sum], ax
        pop cx
        loop frame
        ${exit}
sum dw 0`;
      const { stats } = twin(src, { budget: 4e6 });
      assert.ok(stats.ran > 1e6, JSON.stringify(stats));
    });

    it('mode 12h: write mode 2 with the bit mask, through word writes', () => {
      const src = `org 100h
        mov ax, 12h
        int 10h
        mov ax, 0a000h
        mov es, ax
        mov dx, 3ceh
        mov ax, 0205h         ; write mode 2
        out dx, ax
        mov cx, 200
rows:   mov ax, cx
        and ax, 7
        mov ah, 80h
        xchg al, ah
        mov al, 8
        out dx, ax            ; bit mask
        mov di, cx
        shl di, 4
        mov bx, 40
        mov ax, cx
px:     mov ah, al
        xchg [es:di], ax      ; a word: two bytes through the latches
        inc ax
        add di, 2
        dec bx
        jnz px
        loop rows
        ${exit}`;
      const { stats } = twin(src, { budget: 2e6 });
      assert.ok(stats.ran > 10000, JSON.stringify(stats));
    });

    it('int / iret / popf / sti in compiled code (a polling loop like a demo\'s main loop, with timer interrupts)', () => {
      const src = `org 100h
        mov ax, 25fch
        mov dx, own
        int 21h
        mov si, 20000
poll:   mov ah, 1
        int 16h               ; the BIOS: a key waiting?
        jnz done
        mov bx, 2
        int 0fch              ; the program's own handler
        pushf
        cli
        add [acc], ax
        popf
        sti
        dec si
        jnz poll
done:   ${exit}
own:    push bx
        add bx, [cs:acc]
        mov ax, bx
        pop bx
        iret
acc dw 0`;
      const { stats } = twin(src, { budget: 3e6, ipf: 20000 });
      assert.ok(stats.ran > 100000, JSON.stringify(stats));
    });

    it('the trap flag set by iret/popf single-steps through compiled code (a decryptor that traces itself)', () => {
      // like Second Reality's unpacker: an INT 1 handler changes the key after every instruction of a hot loop
      const src = `org 100h
        mov ax, 2501h
        mov dx, trap
        int 21h
        mov di, 200
heat:   call work             ; (the loop gets hot and compiled)
        dec di
        jnz heat
        pushf
        pop ax
        or ax, 100h
        push ax
        popf                  ; TF: INT 1 after each instruction
        call work
        pushf
        pop ax
        and ax, 0feffh
        push ax
        popf
        ${exit}
trap:   inc ax                ; (the traced code's AX: the key changes every step)
        inc word [cs:steps]
        iret
work:   mov bx, tbl
        mov ax, 1234h
        mov cx, 64
l:      sub [bx], ax
        add bx, 2
        dec cx
        jnz l
        ret
steps dw 0
tbl times 64 dw 0`;
      const r = build(src);
      const { b, stats } = twin(r, { budget: 2e6, slice: 1000 });
      assert.ok(word(b, (b.x.pa_get_load_seg() << 4) + r.symbols.get('steps').v) > 4 * 64, 'traced every instruction');
      assert.ok(stats.ran > 10000, JSON.stringify(stats));
    });

    // the program's code once more in another segment (fs), and direct far calls to it (patched before they get hot)
    const twoSegments = `org 100h
        mov ax, cs
        add ax, 1000h
        mov fs, ax
        mov es, ax
        mov si, 100h
        mov di, si
        mov cx, end_ - 100h
        rep movsb
`;
    /** Without tail calls, so every exit from a region counts as a call from the run loop. */
    const unchained = (src, budget = 2e6) => twin(src, { budget, setup: (m) => { m.jit = new Jit(m.x); m.jit.chain = false; } });

    it('a direct far call and its retf stay in one region; the same offsets in two segments are different code', () => {
      const { b, stats } = unchained(`${twoSegments}
        mov [c1 + 3], fs
        mov dword [fs:site], 0CB000705h ; there: add ax, 7 / retf
        mov si, 5000
again:  call near1
site:   add ax, si              ; (both segments' near1 return to this offset)
        xor [acc], ax
c1:     call 0:again
        dec si
        jnz again
        ${exit}
near1:  rol ax, 1
        ret
acc dw 0
end_:`);
      assert.ok(stats.ran > b.cpu.icount * 0.6, JSON.stringify(stats));
      assert.ok(stats.runs < 500, `${stats.runs} calls from the run loop for 5000 rounds`);
    });

    it('a write into the far subroutine throws the region away', () => {
      const { stats } = unchained(`${twoSegments}
        mov [c1 + 3], fs
        mov si, 4000
again:  call 0:sub_
c1 equ $ - 5
        test si, 1FFh
        jnz .same
        add word [fs:sub_ + 1], 3
.same:  dec si
        jnz again
        mov [acc], dx
        ${exit}
sub_:   mov ax, 1
        add dx, ax
        retf
acc dw 0
end_:`);
      assert.ok(stats.dropped >= 5, JSON.stringify(stats));
    });

    it('a far call whose return address lands in the subroutine it calls: the new bytes run', () => {
      unchained(`${twoSegments}
        cli
        mov [c1 + 3], fs
        mov [c2 + 3], fs
        mov ax, fs
        mov ss, ax
        mov cx, 4000
        mov sp, sub_ + 6        ; the 4 bytes pushed are the number in mov eax, ...
again:
c1:     call 0:sub_
c2:     call 0:sub_
        dec cx
        jnz again
        mov [acc], edx
        ${exit}
sub_:   mov eax, 11223344h
        rol edx, 1
        xor edx, eax
        retf
acc dd 0
end_:`);
    });

    it('chains regions: ret, retf, iret and int go straight on in compiled code (and without tail calls, through the run loop)', () => {
      const src = `org 100h
        mov ax, 25fdh
        mov dx, handler
        int 21h
        mov [farptr + 2], cs
        mov si, 3000
again:  call near1
        call far [farptr]
        int 0fdh
        sti
        dec si
        jnz again
        ${exit}
near1:  add [acc], si
        ret
far1:   xor word [acc], 5a5ah
        retf
handler: inc word [acc]
        iret
farptr dw far1, 0
acc dw 0`;
      const r = build(src);
      const chained = twin(r, { budget: 2e6 }).stats;
      const plain = twin(r, { budget: 2e6, setup: (m) => { m.jit = new Jit(m.x); m.jit.chain = false; } }).stats;
      assert.ok(chained.ran > 30000 && plain.ran > 30000, JSON.stringify({ chained, plain }));
      assert.ok(chained.runs * 4 < plain.runs, `calls from the run loop: ${chained.runs} chained, ${plain.runs} without`);
    });

    it('chained code stops for an interrupt that became deliverable (iret setting IF over a pending timer tick)', () => {
      const src = `org 100h
        mov ax, 2508h
        mov dx, timer
        int 21h
        mov ax, 25fdh
        mov dx, setif
        int 21h
        mov si, 4000
again:  cli
        mov cx, 40
busy:   add [acc], cx         ; (with IF off: a timer tick becomes pending meanwhile)
        loop busy
        int 0fdh              ; its iret turns IF on: the pending tick comes right after it
        call near1
        mov ax, [ticks]
        add [acc], ax
        dec si
        jnz again
        ${exit}
near1:  xor word [acc], 1234h
        ret
setif:  push bp
        mov bp, sp
        or word [bp + 6], 200h
        pop bp
        iret
timer:  inc word [cs:ticks]
        push ax
        mov al, 20h
        out 20h, al
        pop ax
        iret
ticks dw 0
acc dw 0`;
      const { stats } = twin(src, { budget: 3e6, ipf: 3000 });
      assert.ok(stats.ran > 100000, JSON.stringify(stats));
    });

    it('a divide error leaves the region before the div: the program\'s own handler runs', () => {
      const src = `org 100h
        mov ax, 2500h
        mov dx, handler
        int 21h
        mov cx, 3000
l:      mov ax, cx
        xor dx, dx
        mov bx, cx
        and bx, 7
        div bx                ; BX = 0 every 8th time
        add [sum], ax
        loop l
        ${exit}
handler: mov bx, 1            ; (the return address is the div itself: it runs again with BX = 1)
        inc word [errors]
        iret
sum dw 0
errors dw 0`;
      const r = build(src);
      const { b, stats } = twin(r, { budget: 2e6 });
      assert.equal(word(b, (b.x.pa_get_load_seg() << 4) + 0x100 + r.bytes.length - 2), 375);
      assert.ok(stats.ran > 10000, JSON.stringify(stats));
    });
  });
});
