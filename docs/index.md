# PocketASM documentation

PocketASM is an x86 assembler, emulator and step debugger that runs in the browser, on desktops and phones, also offline.
You write 16-bit real-mode programs (DOS `.COM` programs, boot sectors, QBasic routines), run them on an emulated PC
with VGA graphics, sound and a DOS-like environment, and step through them in the debugger.

## Contents

- [Getting started](getting-started.md): your first program, running, the screen, input
- [Projects](projects.md): projects and folders, files, include files, `pasm.json`
- [Assembler](assembler.md): NASM and FASM syntax, directives, expressions, macros
- [Instructions](instructions.md): every supported instruction
- [The machine](machine.md): memory, program loading, video, I/O ports, interrupts, timer, sound
- [BIOS and DOS](bios-dos.md): reference of all supported INT functions, files, standard input/output
- [Debugger](debugger.md): breakpoints, stepping, registers, memory, keys
- [Export](export.md): listings, hex dumps, QBasic loaders, C arrays, `.COM` files
- [Snippets and examples](snippets.md)

In the app, **F1** opens this help. In the editor, F1 shows the reference for the instruction, directive or
interrupt call under the cursor.

## What's supported

| Area | Supported | Not supported |
|------|-----------|---------------|
| Assembler | NASM and FASM syntax (switchable), 8086/186 + 386 registers and instructions, macros, local labels, `times`/`dup`, `equ`, expressions, include files, the FPU (`dq`/`dt` and float constants), 32-bit code (`bits 32`/`use32`), conditions (`%if`/`if`), repeated blocks, structures | `match`, contexts (`%push`) |
| CPU | 16-bit real mode, 8/16/32-bit operands, all instructions in [the list](instructions.md), the x87 FPU, MMX, SSE and SSE2, protected mode (rings, tasks, paging); ~35–50 million instructions per second | V86 mode, SSE3 and later |
| Video | text mode 03h (80×25, 80×28, 80×50, 16 colours, the IBM VGA fonts, user-defined fonts), VGA mode 13h (320×200, 256 colours, BIOS and DOS text output), unchained modes (Mode X 320×240, Mode Y, page flipping, split screen, latches), the DAC palette, the retrace bit | 16-colour and CGA modes, blinking |
| Input | keyboard (INT 16h, port 60h, INT 9), on-screen keys on phones, game controllers (as keys) | mouse, joystick port |
| Timer | 8254 PIT (all modes), 8259 PIC, BIOS tick counter, INT 8/1Ch hooking | — |
| Sound | PC speaker, Sound Blaster 2.0 (DSP 2.01, 8-bit DMA), OPL2/AdLib FM, MPU-401 MIDI (built-in OPL2 synth or a Web MIDI device) | SB Pro/16 stereo and 16-bit, OPL3, ADPCM, recording |
| DOS | console I/O, files and directories (drive C: = the project, more drives via `pasm.json`), standard input, command line | FCBs, EXE files, running other programs, memory allocation (always succeeds) |
| Debugger | breakpoints, step into/over, continue, registers, flags, stack, memory, `int3` | watch expressions, conditional breakpoints |
