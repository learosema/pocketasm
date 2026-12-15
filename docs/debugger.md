# Debugger

The **Debug** view (desktop: in the sidebar, from the activity bar; phone: under the screen on the run screen) shows the
registers, flags, memory and stack, and updates them while the program runs. On a desktop it also lists the
breakpoints of all files: click one to go there, **×** removes it.

## Breakpoints

Tap a line number in the editor (or press **F2** on the cursor line) to set or remove a breakpoint. The program stops
before that line's instruction. An `int3` instruction in the code stops it too. Breakpoints are remembered with the
program.

## Running and stepping

| Button | Key | What it does |
|--------|-----|--------------|
| ▶ / ⏸ | F9 | continue / pause; when no program is paused, or its code changed, it runs from the start |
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
- **Protected mode** (while it's on, or in unreal mode): `cr0` with PE and TS, the GDT's and IDT's base and limit,
  and each segment register's selector, base and limit (`32` for a 32-bit code or stack segment). In 32-bit code the
  source line, breakpoints and the Disassembly follow EIP (the linear address is the code segment's base + EIP).
- **FPU** (once the program has used it): `st0` … `st7` (empty registers say so; changed values are highlighted;
  hover one to see its 80-bit form), the status word's TOP, C3–C0 and exception flags (IE ZE OE UE PE SF), and the
  rounding mode from the control word.
- **Stack:** the words at `SS:SP` and above (`>` marks the top).
- **Memory:** 128 bytes in hex and ASCII. Type an address: `cs:100`, `ds:0`, `a000:0`, `es:di`, `1234:5678`, or a
  register like `si` (with DS). It starts at the program's entry point. The bytes of the current instruction are
  highlighted.

## Programs without source

A `.COM`, `.EXE` or boot sector image (`.IMG`, loaded at 0000:7C00) in the project runs without assembling: select it in
the explorer and press **Run** (it becomes the [main file](projects.md#the-main-file)). Where there is no source (such a
program, or the BIOS, or code the program wrote itself), the debugger shows the **disassembly** around `CS:IP`
instead: on the desktop in a *Disassembly* tab next to the files (it opens by itself for a program without source;
**View → Disassembly** opens it any time), on a phone in the run screen. Click a line for a breakpoint on that address. **Over** (F8) runs a `call`, `int`,
`loop` or `rep` instruction to its end.

The disassembly uses NASM syntax, the way `ndisasm` writes it (`mov ax,[bx+si+0x5]`, jumps with their target address).
Bytes that aren't an instruction show as `db`.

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
