# Debugger

The **Debug** view (desktop: in the sidebar, from the activity bar; phone: under the screen on the run screen) shows the
registers, flags, memory and stack, and updates them while the program runs. On a desktop it also lists the
breakpoints of all files: click one to go there, **×** removes it.

## Breakpoints

Tap a line number in the editor (or press **F2** on the cursor line) to set or remove a breakpoint. The program stops
before that line's instruction. An `int3` instruction in the code stops it too (unless the program installed its own INT 3 handler: then `int3` calls that, as some programs use it). Breakpoints are remembered with the
program.

## Running and stepping

| Button | Key | What it does |
|--------|-----|--------------|
| ▶ / ⏸ | F9 | continue / pause; when no program is paused, or its code changed, it runs from the start |
| Build (desktop; phone: the Export tab) | Ctrl+Shift+B | write the open source file's program into the project, without running it ([Build](projects.md#build)) |
| Step | F7 (or F11) | execute one instruction; goes into calls and interrupts |
| Over | F8 (or F10) | execute one instruction; a `call` or `int` runs until it returns |
| ↺ | Ctrl+F2 | restart the program (load it again) |
| ▶ Run (phone header; Run menu on desktop) | Ctrl+Enter | assemble, load and run from the start |

On desktop there is one run button: it says **Run**, **Continue** or **Pause**.

When the program stops, the editor scrolls to the current line, which is highlighted. On a phone, the run screen shows the
lines around it.

A hardware interrupt (the timer, a key) that arrives during a step runs completely and invisibly, so a step doesn't
land in the BIOS. A step on `hlt` waits for the next interrupt.

## What you see

- **Registers:** `eax` … `edi`, `eip` and the segment registers in hex; values that changed since the last stop are
  highlighted.
- **Flags:** O D I T S Z A P C (1 = set) and the whole FLAGS register.
- **Protected mode** (while it's on, or in unreal mode): `cr0` with PE, PG, TS and WP, CPL and IOPL, `cr3` and `cr2`
  (with paging), the GDT's and IDT's base and limit, the task register and the LDT (selector, base, limit), and each
  segment register's selector, base and limit (`32` for a 32-bit code or stack segment). **GDT**, **LDT** and **IDT**
  open into their entries, each decoded: segments (code/data, 16/32-bit, base, limit, DPL), TSS and LDT descriptors,
  call, interrupt, trap and task gates (their target); not present ones are dimmed. In 32-bit code the
  source line, breakpoints and the Disassembly follow EIP (the linear address is the code segment's base + EIP).
- **FPU** (once the program has used it): `st0` … `st7` (empty registers say so; changed values are highlighted;
  hover one to see its 80-bit form), the status word's TOP, C3–C0 and exception flags (IE ZE OE UE PE SF), and the
  rounding mode from the control word.
- **Editing** (while the program is paused): click a register's value to type a new one in hex (Enter applies, Esc
  cancels; segment registers in real mode, where the base follows like `mov es, ax`); click a flag to toggle it; click a
  byte in the memory view and type two hex digits, which write it and move on to the next byte (arrows move, Esc stops).
  In the 16-colour modes and Mode X, a byte edited at `A000:xxxx` goes into all four planes.
- **Stack:** the words at `SS:SP` and above (`>` marks the top).
- **Memory:** 128 bytes in hex and ASCII. Type an address: `cs:100`, `ds:0`, `a000:0`, `es:di`, `1234:5678`, or a
  register like `si` (with DS). A number with 5 or more hex digits is a linear address, also beyond the first
  megabyte: `110000` (the HMA, XMS), `200000`. In protected mode `ds:esi` and the like use the segment's base from its
  descriptor, and linear addresses go through paging (`??`: a page that isn't present). It starts at the program's
  entry point. The bytes of the current instruction are highlighted.

## Programs without source

A `.COM`, `.EXE` or boot sector image (`.IMG`, loaded at 0000:7C00) in the project runs without assembling: select it in
the explorer and press **Run** (it becomes the [main file](projects.md#the-main-file)).

Clicking an executable in the explorer opens its **disassembly** in a tab of its own, named after the file in italics
(*MTV.EXE*), one tab per executable. Before it runs, the tab shows the file decoded from its entry point: a `.COM` from
01A2:0100, an `.EXE` from the CS:IP in its header (as it will be in memory, loaded at 01B2h), a boot sector from 0000:7C00.
When the program stops, its tab follows `CS:IP`. Where an assembled program has no source (the BIOS, or code it wrote
itself), **View → Disassembly** opens a tab named after its output file (*HELLO.COM*); on a phone the run screen shows the
instructions around `CS:IP`.

Stopped outside the program (in the BIOS, in DOS, in a resident program), a note line at the top says where, for
example *In the BIOS (INT 16h, waiting for a key) at F000:FF16 · called from 01A2:0102, continues at 01A2:0104*, and the
tab shows the program's code around the place it returns to, that line marked. **Show the code at CS:IP** shows the BIOS
code instead (and **Step** goes into it as usual). Click a line for a breakpoint on that address. **Over** (F8) runs a
`call`, `int`, `loop` or `rep` instruction to its end.

The disassembly uses NASM syntax, the way `ndisasm` writes it (`mov ax,[bx+si+0x5]`, jumps with their target address).
Bytes that aren't an instruction show as `db`.

### Source for an executable

An executable and a source file with the same name in the same folder belong together (*HELLO.COM* and *HELLO.ASM*,
also `.nasm`, `.fasm`, `.s`). A bar above the executable's tab says how they relate:

- **No source:** **Create HELLO.ASM from it** disassembles the file into source that assembles back to exactly the same
  bytes (checked before it's written). Code PocketASM can follow from the entry point becomes instructions, with labels
  for jump targets (`loc_0123`) and for data the code points at (`dat_0456`). When an `.EXE` has 64 KB or more behind
  its program (a demo's data, for example), that goes into a file of its own (`DEMO.DAT`), which the source includes
  with `incbin`; jump tables (`jmp [bx+table]`, a
  `cmp` before it gives their size) become `dw` lists of labels (`tab_0130`), and the code they point at is followed
  too. Everything else stays `db` (data, or code reached in ways it can't see). An instruction that assembles to other
  bytes than the file has (the same instruction can often be encoded in two ways) is written as `db` with the
  instruction in a comment. Where the program's instructions between two registers use the other encoding than
  PocketASM's (many compilers do that), a line `%pragma pocketasm regs r,rm` comes before them and they stay instructions
  (see [Assembler](assembler.md)). A program made of parts with different encodings gets such a line at each change. In a FASM project the file is called *HELLO.nasm*, as the disassembly is NASM syntax.
- **Comments say what the code does** where that's certain. Interrupts and ports: `int 0x21  ; DOS: open a file to read:
  "LEVEL1.DAT"`, `out dx, al  ; VGA: palette index`, `mov es, ax  ; ES = graphics memory`. PocketASM follows the values
  of AX, BX, CX, DX, DS and ES through the program; where several paths lead to different values, or after a call, there's
  no comment. "Usually" marks what compilers use an interrupt for by convention (the overlay manager, the floating-point
  emulator). Above a routine: what it does itself, what the routines it calls do (up to three calls deep), and how many
  places call it (calls through pointers aren't counted).
  A few patterns are guessed, and marked **probably**: waiting for the vertical retrace, setting the palette, copying a
  block to the screen, clearing or filling screen memory, and changing how often the timer ticks.
- **Routines' parameters** are described above each routine: `Near, 6 bytes of parameters, which it removes (Pascal's
  convention)`, whether it returns a value (a caller reads AX, AL or DX:AX), and what each one is: a byte, a word, a
  near or far pointer (and whether the routine writes through it, as with a Pascal `var` parameter), a 32-bit number, a
  real, an FPU number. Pascal's parameters are numbered first to last as in the source (the first is at the highest
  `[bp+…]`), C's the other way round. A parameter passed on to a library routine known by name gets that routine's word
  for it (`byte (Crt_GotoXY's column)`), marked **probably** when it's changed on the way. Names can't be recovered,
  and types of the same size (`integer`, `word`) can't be told apart. In a program made by Watcom C (its runtime says
  so), parameters in registers are described too, Watcom's default: `Parameter 1, DX:AX: a far pointer`, from what a
  routine reads before setting it.
- **Library routines** in an `.EXE` are recognised by their bytes and get their names (`memcpy_2999_0189`), with a
  comment above them: those of the runtime libraries of Borland Pascal 7.01 (Crt, Dos, Graph and the other units; those of
  System are all just named `System`), Borland C++ 3 (also its class libraries and Turbo Vision), Microsoft QuickC 2 and QuickBASIC 4.5,
  and Open Watcom (16-bit), as far as they are the same byte for byte
  (apart from the addresses the linker fills in). Short routines, and ones that look alike, keep `loc_…`.
- **Similar routines** get a comment with a score: `; similar to fclose (85%), a routine of a compiler's library` for a
  library routine built by another compiler version or for another memory model, and `; nearly the same as
  loc_0000_208e (100%)` for two of the program itself. Compared are runs of instructions without their addresses and
  register numbers, so 100% doesn't mean the same bytes. It's a guess: the label keeps its `loc_…` name.
- **Code nothing visible leads to** (called through pointers or tables in the data) is found in an .EXE by how it looks, also where tables of
  words point (routines called through them).
  A small model trained on compiled programs (logistic regression, about 500 weights) weighs what the bytes decode to:
  which instructions, how much is text or zeros, where the jumps go. It runs on your device, and no language model is
  involved. What it takes has a comment at its label that says it was found this way. It's a guess and can be wrong;
  the source assembles to the same bytes either way.
- **An .EXE** becomes a flat source that writes the whole file: the MZ header (sizes, header length, entry point and
  stack computed from labels where they match), the relocation table, the program's segments and whatever follows the
  program in the file. Segments start where the program's segment values point (`s_0012:`); `seg_0012` is that
  segment's paragraph in the program, and the words the loader fixes up are written that way (`mov ax, seg_0012`,
  `call seg_0012:loc_0012_0040 - s_0012`). Labels are named by segment and offset (`loc_0012_0040`). Data gets a name
  where the program's DS is known (`mov ax, [dat_0012_0034 - s_0012]`): PocketASM follows the segment values through
  registers, the stack and calls, also for the `es:` and `cs:` prefixes. Where paths disagree or it can't follow one,
  the number stays, and also for data beyond the end of the file (uninitialized variables). A source like that
  assembles to a file that starts with an MZ header, and PocketASM runs it as an `.EXE` (as DOS does with any program
  file that starts with "MZ"). Packed programs show only their unpacker as code: unpack them first.
- **Packed programs** (LZEXE, PKLITE, UPX, EXEPACK, DIET): the program's code isn't readable in the file. **Unpack to
  HELLO_U.EXE** lets the program's own unpacker run, in a machine without screen and sound, and writes the unpacked
  program as a new file next to it. **Create … from it** there gives readable source. That source builds the unpacked file,
  not the packed one. The new file can have some bytes more at the end than the program had before it was packed. A program
  that was packed twice is unpacked twice, and a protection that decrypts the program below the packer comes off too. Data after the program in an `.EXE` file is kept, at the end again: a program
  that looks for it at a fixed place in its file won't find it there. Programs
  that check their own file, or unpack parts of themselves later, may not work.
- **Programs inside a program:** demos often carry one program per part, scrambled, in the data behind the main one. An
  `.EXE` with more than 64 KB of such data has **Collect programs** instead of **Unpack to…**. It runs the program as
  usual, and each program that it loads and starts itself is saved in a folder next to it, unpacked: `SECOND_P/MAIN.EXE`
  is the main program without the data behind it, `PART01.EXE`, `PART02.EXE`, … are the others in the order they
  started. Only what runs is found, so let a demo play to its end. **Stop** ends it earlier; collecting again adds what
  is missing. The programs can be read and made into source, but many need the one that started them, and don't run on
  their own. Programs started from files of their own (INT 21h/4Bh) aren't collected.
- **Builds exactly this file:** the source and the executable match; **Open HELLO.ASM** opens it.
- **Doesn't build it:** how many bytes differ and where the first one is. **Build HELLO.COM from the source** writes the
  assembled source over the executable; **Run HELLO.COM as it is** runs the file (it becomes the main file);
  **Disassemble again** replaces the source with a new disassembly (after asking); **Show the differences** lists the
  addresses, the file's and the source's bytes and the source line that made them.

The same bar appears above the source's editor while it doesn't build its executable.

## Speed and Slow-mo

The speed list changes how fast the emulated CPU runs; *Slow-mo* runs the whole machine 20 times slower (including the
timer and the video), so you can watch a program work. See [Getting started](getting-started.md#speed).

## Status messages

| Message | Meaning |
|---------|---------|
| Paused at CS:IP | stopped at a breakpoint or by pausing |
| Waiting for a key… | the program waits for keyboard input: click the screen and type |
| Program terminated … | the program ended (`ret`, `int 20h`, INT 21h/4Ch) |
| CPU halted (HLT) | `hlt` with interrupts disabled: nothing can wake the CPU |
| Invalid or unsupported opcode … | the CPU met an instruction it doesn't know (e.g. code ran into data) |
