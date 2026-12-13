# Assembler

PocketASM assembles 16-bit x86 code in **NASM** or **FASM** syntax (**⚙ Settings**, or the file extension `.nasm` / `.fasm`). Both produce the same
machine code; the built-in examples and snippets are written in NASM syntax and converted when FASM is selected.
The result is a flat binary: what you write is what ends up in memory, starting at the `org` address.

## Program layout

| `org` | What it is | Where it's loaded |
|-------|------------|-------------------|
| `100h` | a DOS `.COM` program | segment 1000h, after the PSP: `CS = DS = ES = SS = 1000h`, `SP = FFFEh`. A plain `ret` ends the program |
| `7C00h` | a boot sector | segment 0 at 7C00h, `SP = 7C00h` |
| anything else (e.g. `0`) | raw code, e.g. a QBasic routine | segment 1000h at the `org` offset |

## Directives

| Directive | NASM | FASM | Meaning |
|-----------|------|------|---------|
| `org` | `org 100h` | `org 100h` | address of the first byte |
| `bits` `use16` | `bits 16` | `use16` | 16-bit code (the only mode) |
| `db` `dw` `dd` | `db 1, 'text', 0` | same | define bytes, words, doublewords (strings in `'…'` or `"…"`) |
| `resb` `resw` `resd` `rb` `rw` `rd` | `resb 10` | `rb 10` | reserve space (zeros) |
| `times` `dup` | `times 64 db 0`, `times 3 inc ax` | `times 64 db 0` or `db 64 dup (0)` | repeat a statement (any instruction or data; `$` advances with each repetition, e.g. `times 510-($-$$) db 0`) |
| `equ` | `N equ 10` (a number) | `N = 10` (a number); `X equ text` (text) | constants |
| `%define` `%assign` | `%define N 10`, `%assign i i+1` | — | NASM constants |
| `align` `alignb` | `align 4` | `align 4` | pad to a multiple (with `nop` = 90h) |
| `%macro` `macro` | `%macro name 2` … `%endmacro` | `macro name a, b { … }` | macros, see below |
| `section` `global` `extern` `cpu` | accepted | — | ignored (flat binary) |

## Include files

`%include "file.inc"` (NASM) and `include 'file.inc'` (FASM) insert another file of the [project](projects.md). The
name is relative to the including file, then to the project's root. Includes can be nested (up to 16 deep).

## Labels

- `name:` defines a label. In NASM, labels have no size: write `mov word [count], 5`. In FASM, data labels get the size
  of their data (`count dw 0` makes `[count]` a word), and `mov [count], al` is an error.
- `.name` is a **local label**: it belongs to the last label without a dot, so `.loop` can be used in many routines.
- FASM: `@@:` is an anonymous label, `@b` / `@f` jump to the previous / next one.
- `$` is the address of the current line, `$$` the start of the section (the `org`).

## Numbers and expressions

Numbers: `255`, `0FFh`, `0xFF`, `0b1010`, `1010b`, characters `'A'`. Expressions use `+ - * /` and parentheses. In NASM
also `%` (modulo), `//` (signed division), `& | ^ ~ << >>`. FASM writes `mod and or xor not shl shr`.

The two dialects order the operators differently: in NASM `1 + 2 << 3` is `(1 + 2) << 3`, as in C; in FASM `shl` binds
tighter than `+`. When PocketASM converts NASM code to FASM, it adds parentheses so the meaning stays the same.

## Memory operands

`[bx]`, `[bx+si+4]`, `[bp-2]`, `[label]`, `[es:di]` (segment override), and with 32-bit registers `[ebx+ecx*4+8]`
(addresses still wrap at 64 KiB). Without a register in the operand, the size must be clear: `mov byte [x], 1`.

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

Parameters are `%1` … `%9`; `%%name` is a label that is new for every use of the macro. FASM:

```fasm
macro setdac index, r, g, b {
        mov     dx, 3C8h
        mov     al, index
        ; ...
}
```

with `local name` for labels inside. When NASM macros are converted to FASM, the parameters take their names from the
comment of the `%macro` line (as above) when it lists one name per parameter.

## Not supported

FPU instructions, 32-bit code (`bits 32` / `use32`), conditional assembly (`%if`, `if`),
`repeat`, structures, and output formats other than a flat binary.
