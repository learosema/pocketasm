# Assembler

PocketASM assembles 16-bit x86 code in **NASM** or **FASM** syntax (**⚙ Settings**, or the file extension `.nasm` / `.fasm`). Both produce the same
machine code; the built-in examples and snippets are written in NASM syntax and converted when FASM is selected.
The result is a flat binary (what you write is what ends up in memory, starting at the `org` address), or a DOS
`.exe` file with segments: see [EXE files](#exe-files-mz).

## Program layout

| `org` | What it is | Where it's loaded |
|-------|------------|-------------------|
| `100h` | a DOS `.COM` program | as in DOS, after the PSP in the first free memory: `CS = DS = ES = SS =` the PSP's segment (01A2h, as in DOSBox), `SP = FFFEh`. The other registers as in DOS: `AX = BX = 0`, `CX = 00FFh`, `DX = CS`, `SI = 0100h`, `DI = SP`, `BP = 091Ch`. A plain `ret` ends the program |
| `7C00h` | a boot sector | segment 0 at 7C00h, `SP = 7C00h` |
| anything else (e.g. `0`) | raw code, e.g. a QBasic routine | segment 1000h at the `org` offset (another one: `run.segment` in [pasm.json](projects.md#pasmjson)) |
| — (an `.exe`) | a DOS `.EXE` program, see [EXE files](#exe-files-mz) | the PSP like a `.COM`'s, the program from 100h bytes after it on (01B2h) |

## Directives

| Directive | NASM | FASM | Meaning |
|-----------|------|------|---------|
| `org` | `org 100h` | `org 100h` | address of the first byte |
| `bits` `use16` `use32` | `bits 16`, `bits 32` | `use16`, `use32` | 16-bit code (the default), or 32-bit code for protected mode: 32-bit operands and addresses by default, `66h`/`67h` select 16 bits |
| `db` `dw` `dd` | `db 1, 'text', 0` | same | define bytes, words, doublewords (strings in `'…'` or `"…"`) |
| `dq` `dt` | `dq 3.14159`, `dt 0.1` | same | define quadwords (8 bytes; integers and expressions exactly up to 64 bits) and ten-byte values (FPU) |
| `resb` `resw` `resd` `resq` `rest` `rb` `rw` `rd` `rq` `rt` | `resb 10` | `rb 10` | reserve space (zeros) |
| `times` `dup` | `times 64 db 0`, `times 3 inc ax` | `times 64 db 0` or `db 64 dup (0)` | repeat a statement (any instruction or data; `$` advances with each repetition, e.g. `times 510-($-$$) db 0`) |
| `equ` `restore` `define` | `N equ 10` (a number) | `N = 10` (a number); `X equ text` (text), `restore X` | constants. Text can be set again; `restore` brings its former value back. `define X text` (FASM) takes the text as it's written, without replacing the constants in it |
| `%define` `%xdefine` `%assign` | `%define N 10`, `%assign i i+1` | — | NASM constants (`%define name` alone: a flag for `%ifdef`; `%xdefine` takes the constants in its value as they are now; both can be set again, `%undef name` removes one); also [with parameters](#macros): `%define arg(n) [bp+2+2*n]` |
| `%if` `%ifdef` `%elif` `%else` `%endif` `if` | `%if N > 2` … `%else` … `%endif` | `if N > 2` … `else` … `end if` | assemble lines only under a condition, see [Conditions](#conditions) |
| `%rep` `%endrep` `%exitrep` `repeat` `while` `break` `rept` `irp` `irps` `match` | `%rep 4` … `%endrep` | `repeat 4` … `end repeat`, `rept 4 i { … }` | repeat lines, see [Repeating](#repeating) |
| `align` `alignb` | `align 4` `alignb 4` `align 4, db 0` | `align 4` | pad to a multiple: `align` with `nop` = 90h, `alignb` with 0, or with the byte you name |
| `%strlen` `%substr` `%strcat` `%defstr` `%deftok` | `%strlen n 'abc'` | — | constants from texts, see [Macros](#macros) |
| `%push` `%pop` `%repl` `%ifctx` | `%push loop` | — | names for macros that belong together, see [Macros](#macros) |
| `struc` `istruc` `virtual` | `struc point` … `endstruc` | `struc point x, y { … }`, `virtual at 0` | structures, see [Structures](#structures) |
| `%macro` `macro` | `%macro name 2` … `%endmacro` | `macro name a, b { … }` | macros, see below |
| `absolute` | `absolute 200h` | `virtual at 200h` | labels for memory outside of the program: `resb`, `resw`, … after it (up to the next `section`) take no room in it |
| `section` `global` `extern` `cpu` | accepted | — | ignored in a flat binary; `segment` / `section` start a segment of an `.exe` |

## EXE files (MZ)

An `.exe` has segments: code, data and stack can each be up to 64 KB, and DOS puts the program wherever there is room,
so the segment values in it are *relocated* when it's loaded. PocketASM writes the same `.exe` as FASM (byte for byte).

**NASM**: choose **⚙ Settings → Output format → EXE (MZ)** for the main file (it's saved in [pasm.json](projects.md#pasmjson)
as `"files": { "main.asm": { "format": "mz" } }`). The source uses NASM's `-f obj` syntax, so it also assembles with
real NASM and a linker:

```nasm
segment code
..start:                        ; the entry point
        mov     ax, data        ; a segment name is its segment (relocated)
        mov     ds, ax
        mov     dx, msg
        mov     ah, 9
        int     21h
        mov     ax, seg msg     ; the segment of a label
        mov     ax, 4c00h
        int     21h

segment data
msg     db 'Hello from an EXE$'

segment stack stack             ; the combine type "stack": SS:SP = this segment, its end
        resb    256
```

**FASM**: the source says it:

```fasm
format MZ
entry main:start                ; CS:IP (without it: the first byte)
stack 400h                      ; stack size (default 1000h), or stack seg:label
heap 0                          ; extra memory in paragraphs (default: all of it)

segment main
start:  mov     ax, text
        mov     ds, ax
        call    far main:print  ; far calls and jumps to seg:label are relocated too
        mov     ax, 4c00h
        int     21h
print:  mov     dx, msg
        mov     ah, 9
        int     21h
        retf

segment text
msg     db 'Hello$'
```

- Every segment starts on a paragraph (16 bytes); labels are offsets in their segment, `$` too.
- Segment values can be used where a 16-bit value goes: `mov ax, data`, `push data`, `dw data`, `dd data:label`,
  `jmp far seg:label`, plus or minus a number. Not in memory addresses or as a byte.
- Reserved data (`resb`, `rb`, …) at the very end isn't stored in the file, only requested as memory.
- When it starts: `DS = ES =` the PSP (with the command line at 80h), `CS:IP` and `SS:SP` from the header.
  End it with `int 21h` / `AH = 4Ch`.
- **Run** loads it like DOS, the debugger shows the source in every segment, and **Export** downloads it as `.EXE`.

## Include files

`%include "file.inc"` (NASM) and `include 'file.inc'` (FASM) insert another file of the [project](projects.md). The
name is relative to the including file, then to the project's root. Includes can be nested (up to 16 deep).

`incbin "file.dat"[, start[, length]]` (NASM) and `file 'file.dat'[:start][, length]` (FASM) put the bytes of a file of
the project into the program, as they are.

## Labels

- `name:` defines a label. In NASM, labels have no size: write `mov word [count], 5`. In FASM, data labels get the size
  of their data (`count dw 0` makes `[count]` a word), and `mov [count], al` is an error.
- `.name` is a **local label**: it belongs to the last label without a dot, so `.loop` can be used in many routines.
- A **far jump or call** goes to a segment and an offset, given in the line or read from memory (the offset first). A size makes the
  offset 16 or 32 bits long, and the two dialects name it differently:

  | Offset | NASM | FASM |
  |--------|------|------|
  | 16 bits | `jmp word far [x]`, `jmp word 8:x` | `jmp far dword [x]`, `jmp dword 8:x` (all 4 bytes) |
  | 32 bits | `jmp dword far [x]`, `jmp dword 8:x` | `jmp far pword [x]`, `jmp pword 8:x` (all 6 bytes; also `fword`) |

  Without a size it's as long as in the code around it (16 bits after `bits 16`).
  So the jump into 32-bit code is `jmp dword 08h:start32` in NASM and `jmp pword 08h:start32` in FASM.
- FASM: `@@:` is an anonymous label, `@b` / `@f` jump to the previous / next one.
- `$` is the address of the current line, `$$` the start of the section (the `org`).

## Numbers and expressions

Numbers: `255`, `0FFh`, `0xFF`, `0b1010`, `1010b`, characters `'A'`. Expressions use `+ - * /` and parentheses. In NASM
also `%` (modulo), `//` (signed division), `& | ^ ~ << >>`. FASM writes `mod and or xor not shl shr`.

The two dialects order the operators differently: in NASM `1 + 2 << 3` is `(1 + 2) << 3`, as in C; in FASM `shl` binds
tighter than `+`. When PocketASM converts NASM code to FASM, it adds parentheses so the meaning stays the same.

Expressions are exact up to 64 bits (`dq 1 << 63`, `0xFEDCBA9876543210 & 0xFFFF0000FFFF`, a constant `big equ 1 << 40`
used in `dq big * 3`). NASM wraps them at 64 bits like nasm does (`0x8000000000000000 * 2` is 0; `>>` of a value from
2^63 up is a logical shift); FASM keeps them exact (a value too big for its place is an error) and its `shr` divides by
2^n rounding toward zero (`-1 shr 1` is 0).

Negative values are one difference from nasm: its `/`, `%` and `>>` work on the unsigned 64-bit number with the same bits,
while PocketASM's keep the sign of values within ±2^53 (`/` rounds toward zero, `>>` shifts the sign in). In 32 bits or
fewer the results are the same when a power of two divides the value exactly, and for shifts by up to 32. Otherwise they
differ: `dd -15 / 4` is -3 (nasm: -4), `dd -15 / 3` is -5 (nasm: 55555550h) and `dd -15 % 4` is -3 (nasm: 1). `//`, the
signed division, gives the same result in both.

NASM's `strict` keeps an immediate at the size you write: `cmp ax, strict word 5` is 3D 05 00, `cmp ax, 5` the shorter
83 F8 05 (also for `push` and `imul`).

Instructions between two registers can be encoded in two ways: `mov ax, bx` is 89 D8 or 8B C3. PocketASM writes the first
one, like nasm and FASM. In NASM syntax, `%pragma pocketasm regs r,rm` switches to the second one from that line on, for
`mov`, `add`, `or`, `adc`, `sbb`, `and`, `sub`, `xor` and `cmp`; `%pragma pocketasm regs rm,r` switches back. Source made
from an executable uses it for the parts of the program that are encoded that way. nasm ignores the line: the program does the same
there, but its bytes differ. Other `%pragma` lines are ignored.

## Memory operands

`[bx]`, `[bx+si+4]`, `[bp-2]`, `[label]`, `[es:di]` (segment override), and with 32-bit registers `[ebx+ecx*4+8]`
(addresses still wrap at 64 KiB). Without a register in the operand, the size must be clear: `mov byte [x], 1`.
A segment register on its own is a prefix for the next instruction: `cs xlat`, `es lodsb`.

## Floating point (FPU)

The x87 instructions take `st0`…`st7` (also `st(0)`…) and memory operands of `dword`, `qword` and `tword` (FASM
also `tbyte`); a label defined with `dd`, `dq` or `dt` gives the size: `fld [pi]`. Float constants (`1.5`, `-2.5e-3`,
`3.`) work in `dd` (single), `dq` (double) and `dt` (80-bit extended), converted exactly like NASM and FASM do (FASM
rounds ties away from zero, NASM to even). NASM's `fadd to st1` is the same as `fadd st1, st0`.

MMX instructions take `mm0`…`mm7` and 64-bit memory (`movd` 32 bits). The MMX registers are the FPU's, as on a real CPU:
`mmN` is the mantissa of the FPU's physical register N, an MMX instruction marks all FPU registers in use (TOP = 0) and
what it writes looks like NaN or infinity to the FPU (exponent FFFFh). So end MMX code with `emms` before FPU code.
`fsave`/`frstor` keep MMX registers exactly (multitasking code saves them that way).

```nasm
        fld     qword [radius]
        fmul    st0, st0
        fldpi
        fmulp                   ; st0 = pi * r^2
        fistp   word [area]     ; rounded by the control word (to nearest)
radius  dq 2.5
area    dw 0
```

## SSE and SSE2

SSE and SSE2 instructions take `xmm0`…`xmm7` and 128-bit memory (`oword`, FASM: `dqword`; the scalar ones `ss`/`sd`
take a `dword`/`qword`). A label's own size doesn't count here, so `movaps xmm0, [vec]` works with `vec dd 1.0, 2.0, 3.0,
4.0`. `movaps`, `movdqa` and every packed instruction with a memory operand need it aligned to 16 bytes (`align 16`),
otherwise the CPU stops with a general protection fault; `movups`/`movdqu` take any address. `movsd` and `cmpsd` with
operands are the SSE2 instructions, without operands the string instructions. The compares also go by NASM's names with
the predicate in them: `cmpltps xmm0, xmm1` is `cmpps xmm0, xmm1, 1`.

SSE is enabled from the start (CR4.OSFXSR and OSXMMEXCPT are set, as an operating system would do; pure DOS doesn't,
but many programs were only tested in a Windows DOS box). The arithmetic is exact like a real CPU's: rounding by
MXCSR, its six exception flags, denormals, DAZ and FTZ, and the NaN rules. An exception unmasked in MXCSR stops the
program with a message (or goes to an INT 13h handler the program installed: vector 19). `rcpps` and `rsqrtps` give the
exact result, where a real CPU gives about 12 bits. The debugger shows the xmm registers and MXCSR once a program has
used SSE (as floats, doubles or hex).

```nasm
        movaps  xmm0, [a]
        mulps   xmm0, [b]       ; four products at once
        movhlps xmm1, xmm0
        addps   xmm0, xmm1
        movaps  xmm1, xmm0
        shufps  xmm1, xmm1, 1
        addss   xmm0, xmm1      ; xmm0 = a . b (the dot product: 70)
        cvtss2si eax, xmm0
        ret
align 16
a       dd 1.0, 2.0, 3.0, 4.0
b       dd 5.0, 6.0, 7.0, 8.0
```

## Macros

NASM:

```nasm
%macro setdac 4                 ; index, r, g, b
        mov     dx, 3C8h
        mov     al, %1
        out     dx, al
        ; ...
%endmacro
        setdac  1, 63, 0, 0
```

Parameters are `%1`, `%2`, …; `%%name` is a label that is new for every use of the macro. `%macro name 1-3 5, 'x'` takes one
to three parameters, with the default values 5 and 'x' for the second and third; with a `+` (`%macro name 2+`) the last
one takes the rest of the line, commas included. Another number of parameters is an error (nasm says so too); a macro
named like an instruction is only used with its own number, so `push ax` stays an instruction next to `%macro push 2`.

- `%macro name 1-*` takes any number of parameters. `%0` is how many there are, `%{2:4}` a list of some, and `%rotate 1`
  moves them all one place, so a [`%rep`](#repeating) can go through them:

```nasm
%macro pushall 1-*
%rep %0
        push    %1
%rotate 1
%endrep
%endmacro
        pushall ax, bx, si
```

- Macros of one name can take different numbers of parameters; each use takes the one that fits. If two fit, the later
  one counts.
- Joining names: `lab%1`, `%{1}_end`; `%+` joins what's on both sides, constants included (`lab %+ i`)
- `{a, b}` is one parameter with a comma in it
- `j%+1` puts a condition code in, `j%-1` the opposite one: with `nz` as the first parameter, they're `jnz` and `jz`

Constants from texts: `%strlen n 'abc'` (3), `%substr c 'abc' 2` (`'b'`; a third number is how many characters, -1 up to the
end), `%strcat s 'ab', 'c'` (`'abc'`), `%defstr s ax` (`'ax'`) and `%deftok r 'ax'` (`ax`).

Macros that belong together share names with `%push`. `%$name` belongs to the last `%push`, `%$$name` to the one around it,
`%pop` ends it. `%repl name` gives it another name, which `%ifctx name` asks for:

```nasm
%macro repeat_ 0
%push repeat_
%$start:
%endmacro
%macro until 1                  ; condition
        j%-1    %$start
%pop
%endmacro

        mov     cx, 3
        repeat_
        dec     cx
        until   z
```

FASM:

```fasm
macro setdac index, r, g, b {
        mov     dx, 3C8h
        mov     al, index
        ; ...
}
```

with `local name` for labels inside, `name*` for a parameter that must be there, `name=5` for a default value, and `name&`
as the last parameter for the rest of the line, commas included.

- Any number of parameters: with `macro name a, [b, c]`, the ones in brackets take as many groups as there are. The body is
  repeated for each group. After `common` it's there once and `b` is the whole list; `reverse` goes from the last group to
  the first, and `forward` is the normal order again.

```fasm
macro pushall [reg] {
        push    reg
}
        pushall ax, bx, si
```

- Joining names: `lab#a`; `` `a`` makes a text of a name
- `<a, b>` is one parameter with a comma in it

**`%define` with parameters** (NASM) works inside a line:

```nasm
%define arg(n)  [bp+2+2*(n)]
        mov     ax, arg(1)      ; mov ax, [bp+2+2*(1)]
```

- There's no space between the name and the bracket. Without brackets, the name stays as it is.
- The parameters go in as text: with `%define twice(x) x*2`, `twice(1+2)` is `1+2*2`, so write `(x)*2`.
- One name can have several with different numbers of parameters. `{a, b}` keeps commas together here too.
- A name isn't replaced inside its own value, so `twice(twice(1))` is an error (nasm says so too).
- `%xdefine` takes the constants in the value as they are at that line.

**Names:**

- Upper and lower case matter in the names of macros and constants. NASM has forms where they don't: `%imacro`,
  `%idefine`, `%ixdefine`, `%iassign`.
- A macro can be named like an instruction and use that instruction: in `%macro push 2` (or `macro push a, b {`), `push`
  is the instruction. In FASM, a macro's name inside itself is the macro of that name before it, if there was one.
- `%rmacro` (NASM) is a macro that can use itself.
- `%unmacro name 2` (NASM) removes the macro with that number of parameters. `purge name` (FASM) removes the last one of
  that name, so the one before it counts again; `restruc name` does it for a `struc`.

FASM has no macros with different numbers of parameters and no `%define` with parameters: when NASM source is converted, macros of one name get a name each (`put_1`, `put_2`), and the value of
a `%define` with parameters is written out where it's used.

When NASM macros are converted to FASM, the parameters take their names from the
comment of the `%macro` line (as above) when it lists one name per parameter.

### Macros that FASM can't express

FASM has nothing like `%0`, `%rotate`, `%-1`, `%push` or `%rmacro`. When NASM source is converted, a macro that needs one of
them becomes a comment, and so does each use, followed by the instructions it makes. The program stays the same:

```nasm
; %macro cc 1
; j%-1 %%s
; %%s:
; %endmacro

; cc e
        jne ..@1.s
..@1.s:
```

## Structures

Names for the places in a block of data, instead of numbers.

**NASM:** `struc` describes the block, `istruc` makes one:

```nasm
struc point
.x:     resw    1
.y:     resw    1
endstruc

p:      istruc point
        at .x, dw 10
        at .y, dw 20
        iend

        mov     bx, p
        mov     ax, [bx+point.y]
        add     bx, point_size          ; the next one
```

- Only `resb`, `resw`, … and `alignb` can be in a `struc`. `name_size` is its size; `struc name, 4` starts at 4.
- `at` lines come in the order of the `struc`. What's left out is filled with zeros.
- A local label after `struc point` belongs to `point`: put a new label before it.

**FASM:** `struc` is a macro that's used with a name in front, which the names with a dot get too:

```fasm
struc point x, y {
        .x      dw x
        .y      dw y
}
p       point   10, 20

virtual at 0                            ; the offsets alone
        point   point ?, ?
        sizeof.point = $
end virtual

        mov     ax, [p.y]
        mov     bx, p
        mov     ax, [bx+point.y]
```

- `.` alone in a `struc` is the name itself: `. db text`. The parameters work as in a [macro](#macros).
- `virtual at address` … `end virtual` gives labels an address without putting anything into the program; without `at`, it
  starts at the current one. With a register (`virtual at bx`), the labels in it can be used on their own: `[p.y]` is then
  `[bx+2]`.

When NASM source is converted to FASM, a `struc` becomes a `virtual at 0`.

## Conditions

Lines are assembled only if a condition holds. Inside a macro it can depend on the parameters:

```nasm
%macro load 2                   ; register, value (NASM)
%ifidn %2, 0
        xor     %1, %1
%else
        mov     %1, %2
%endif
%endmacro
        load    ax, 0           ; xor ax, ax
```

```fasm
macro load reg, value {
  if value eq 0
        xor     reg, reg
  else
        mov     reg, value
  end if
}
```

**NASM** decides while it reads the source, so the condition can use numbers, `%define` / `%assign` / `equ` constants from
above and parameters, but no labels:

- `%if`: numbers with C's operators (`== = != < > <= >= && || ^^ ! & | ^ ~ << >> + - * / %`)
- `%ifdef name`: is there a `%define` of that name?
- `%ifidn a, b`: are the two the same text? `%ifidni` ignores upper and lower case
- `%ifnum x`, `%ifstr x`, `%ifid x`: is it a number, a text in quotes, a name (or register)?
- `%ifempty x`: is there nothing? `%ifmacro name 2`: is there a macro of that name (for two parameters)?

Each has an opposite with `n` (`%ifndef`, `%ifnidn`, …) and a form for further branches (`%elif`, `%elifidn`, …).
`%error text` stops with that text.

**FASM** decides while it assembles, so labels work too, also later ones (`if end_of_data - data > 512`):

- comparisons `= <> < > <= >=`; `~` (not), `&` (and), `|` (or), taken from left to right; use parentheses to group them
- `a eq b`: the same text or register? `a eq` with nothing behind it: is it empty? `a in <ax, bx>`: is it one of these?
- `a eqtype b`: the same kind of operand (number, register, text, memory)?
- `defined name`: does the label or constant exist? `used name`: does anything use it?

When NASM source is converted to FASM, conditions inside macros become `if`. FASM has nothing for some of them (such
as `%ifnum`): a macro with one of those is [written out where it's used](#macros-that-fasm-cant-express).

## Repeating

`times` repeats one statement; these repeat any lines, also inside macros.

```nasm
%assign i 0                     ; a table of squares (NASM)
%rep 16
        dw      i*i
%assign i i+1
%endrep
```

```fasm
repeat 16                       ; the same in FASM: % is 1, 2, 3, ...
        dw      (%-1)*(%-1)
end repeat
```

**NASM:** `%rep` takes a number, constants included, but no labels. `%exitrep` ends the block at once.

**FASM** has two kinds. While it assembles, so labels and `=` constants work:

- `repeat count` … `end repeat`; `%` is the number of the repetition, from 1 on (also in `times 3 db %`)
- `while condition` … `end while`, with the same conditions as `if`
- `break` leaves the innermost of the two

Before it assembles, with the text of the block (the count can use `equ` constants only):

- `rept 4 i { … }`: `i` is replaced by 1, 2, 3, 4; `rept 4 i:0` starts at 0
- `irp r, ax, bx, <1, 2> { … }`: once for each part of the list; `< >` keeps commas together
- `irps r, ax bx cx { … }`: once for each symbol
- `match pattern, text { … }`: once if the text looks like the pattern, otherwise not at all. Names in the pattern stand for
  parts of the text; signs, and words after a `=`, must be there as they are:

```fasm
macro let line {                ; let ax = 5, let ax + 5
        match a==b, line \{ mov a, b \}
        match a+b, line \{ add a, b \}
}
        let     ax = 5
        let     ax + 5
```

Such a block inside a macro or another block is written with `\{` and `\}`.

When NASM source is converted to FASM, `%rep` becomes `repeat`.

## Not supported

`group`, `wrt`, `fix`, `load`, `store`, and output formats other than a flat binary and MZ.
