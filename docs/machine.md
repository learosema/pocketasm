# The machine

The emulated PC is a DOS-era machine: a 16-bit x86 CPU in real mode (with the 386 registers), 1 MiB of memory, VGA,
a keyboard, the timer and interrupt chips, and sound. It runs in a Web Worker as C++ compiled to WebAssembly.
The trap flag works like on the CPU: while TF is set, INT 1 follows every instruction (single-step tracing; some
protected demos and games decrypt their code that way). An `.exe` is loaded like DOS loads it: the program image its
header describes; data appended to the file (a demo's music and pictures) stays in the file for the program to read.

Hot code runs compiled: in plain real mode, code that runs often is translated to WebAssembly while the program runs
(a JIT), which makes CPU-heavy programs several times faster. It behaves exactly like the interpreter, instruction for
instruction, and code that changes itself is noticed byte by byte. The debugger always steps with the interpreter;
Settings › This device › *Compile hot code (JIT)* turns it off.

## Memory

| Address | What's there |
|---------|--------------|
| `0000:0000` | interrupt vector table (256 × segment:offset) |
| `0040:0000` | BIOS data area (see [BIOS data area](bios-dos.md#bios-data-area)) |
| `0162:0000` | the first DOS memory block (MCB): a small shell with the master environment |
| `0181:0000` | the program's environment (`BLASTER=…`, `COMSPEC=…`, then its path) |
| `01A2:0000` | the PSP of the program (a `.COM` program starts at `01A2:0100`; with `autoexec` programs it's higher). As in DOS, don't count on this segment: use CS. `run.segment` in [pasm.json](projects.md#pasmjson) changes it |
| `A000:0000` | VGA memory: mode 13h (320 × 200 bytes, one byte per pixel); the 16-colour modes 0Dh–12h (4 planes) |
| `B000:0000` | text screen in mode 07h (monochrome) |
| `B800:0000` | text screen: 80 × 25 words (character, attribute); 80 × 28 or 80 × 50 with the 8×14 / 8×8 font; the CGA modes 04h–06h |
| `C000:0000` | video BIOS: the ROM fonts 8×16, 8×14, 8×8 (see [fonts](bios-dos.md#int-10h-ah11h-fonts)) |
| `E000:0000` | the EMS page frame: four 16 KB windows (see [EMS](bios-dos.md#xms-and-ems)) |
| `F000:E100` | the XMS driver's entry point |
| `F000:E000` | BIOS INT 8 handler (real code you can chain to) |
| `F000:FF00` | BIOS stubs: the default handler of interrupt n is at `F000:FF00 + n` |
| above 1 MB | 15 MB of extended memory (16 MB of RAM in all): XMS blocks from `110000h`, then the EMS pages; real mode reaches it through the drivers, unreal and protected mode directly (with A20 on) |
| `E0000000h` | the 4 MB of video memory of the VESA modes, in one piece (the [linear frame buffer](bios-dos.md#vesa-vbe)), for unreal and protected mode |

## Video

The emulated card is an IBM VGA with 256 KB and all its BIOS modes (INT 10h AH=00h):

| Mode | What | Memory |
|------|------|--------|
| 00h, 01h | text 40 × 25, 16 colours | `B800:0000` |
| 02h, 03h | text 80 × 25, 16 colours | `B800:0000` |
| 04h, 05h | CGA 320 × 200, 4 colours (2 bits per pixel, even lines at `B800:0000`, odd lines at `B800:2000`) | `B800:0000` |
| 06h | CGA 640 × 200, 2 colours (1 bit per pixel, the same two banks) | `B800:0000` |
| 07h | text 80 × 25, monochrome (attributes: 07h normal, 0Fh bright, 01h underlined, 70h reverse) | `B000:0000` |
| 0Dh, 0Eh | EGA 320 × 200, 640 × 200, 16 colours (4 planes) | `A000:0000` |
| 0Fh | EGA 640 × 350 monochrome | `A000:0000` |
| 10h | EGA 640 × 350, 16 colours | `A000:0000` |
| 11h, 12h | VGA 640 × 480, 2 and 16 colours | `A000:0000` |
| 13h | VGA 320 × 200, 256 colours | `A000:0000` |
| 100h–107h | VESA 640 × 400 to 1280 × 1024, 256 colours (INT 10h AX=4F02h, see [VESA](bios-dos.md#vesa-vbe)) | 4 MB through a 64 KB window at `A000:0000`, or all of it at `E0000000h` |
| 10Dh–11Ah | VESA 320 × 200 to 1280 × 1024 with 32,768 or 65,536 colours, up to 1024 × 768 with 16.8 million | the same |

The picture is drawn from the VGA registers in every mode, text included, so programs that program the CRTC, the
attribute controller or the planes themselves (tweaked modes, a virtual screen wider than the display, smooth
scrolling, split screens, their own fonts loaded into plane 2) work too. The screen keeps a 4:3
shape, so 640 × 200 and 640 × 350 pixels are stretched like on a monitor.

- **Mode 03h** (text, 80 × 25): characters in code page 437, attributes = background (bits 4–6) and foreground colour
  (bits 0–3). INT 10h teletype output, cursor, scrolling. The screen is drawn like a real VGA: 720 × 400 pixels,
  9-pixel-wide character cells with the original IBM fonts; the box-drawing characters C0h–DFh repeat their 8th column
  so lines join. Programs can load their own fonts (INT 10h AH=11h): changed glyphs show up at once, and the 8×14 and
  8×8 fonts give 80 × 28 and 80 × 50 characters. Attribute bit 7 blinks the character (INT 10h AX=1003h BL=0 turns
  it into bright backgrounds instead). The 16 colours go through the attribute controller's palette (AX=1000h).
- **The 16-colour modes** (0Dh–12h): each pixel is 4 bits, one in each plane; a byte of a plane holds 8 pixels. Write
  through the map mask (sequencer register 2), set/reset, the bit mask and the write modes 0–3 of the graphics
  controller, as on the real card; INT 10h/0Ch and 0Dh draw and read single pixels.
- **The CGA modes** (04h–06h): 4 pixels per byte (2 bits, the highest first) or 8 (1 bit). INT 10h AH=0Bh picks the
  palette (green/red/brown or cyan/magenta/white) and the background colour.
- **Mode 13h** (320 × 200, 256 colours): write pixels to `A000:y*320+x`. INT 10h/0Ch and 0Dh also work.
- **Text in graphics modes:** INT 10h and DOS output is drawn into the picture with the font INT 43h points to (8×8 in
  the 200-line modes, 8×14 in the 350-line modes, 8×16 at 480 lines) and scrolls at the bottom.
- **Unchained modes (Mode X, Mode Y, …):** set mode 13h, then switch chain-4 off (sequencer register 4) and change
  the CRTC, as described in the usual Mode X articles. The VGA has 256 KB in 4 planes: pixel x is in plane `x & 3`.
  Everything a program does with the VGA registers works as on the real card, see [VGA registers](#vga-registers):
  320 × 200 with 4 pages (Mode Y), 320 × 240 (Mode X), 320 × 400, 360 wide and other tweaked modes, page flipping,
  hardware scrolling, split screen, latch copies, write modes 0–3, read modes 0–1. The picture follows the CRTC
  registers, and a new start address takes effect at the next vertical retrace, so page flips don't tear.
- **Palette (DAC):** port `3C8h` = index to write, then three writes to `3C9h` (red, green, blue, 0–63 each, or 0–255 after [4F08h](bios-dos.md#vesa-vbe)); `3C7h` =
  index to read, then three reads from `3C9h`. `3C6h` is the pixel mask. INT 10h/10xxh sets and reads the palette too.
- **Retrace:** port `3DAh` bit 3 is 1 during the vertical retrace (the last 10% of each of the 70 frames per second).
  Wait for it to change the palette or the screen without flicker. Reading `3DAh` also resets the attribute
  controller's index/data flip-flop.

### VGA registers

| Ports | Registers | Emulated |
|-------|-----------|----------|
| `3C4h` / `3C5h` | sequencer | `02h` map mask (which planes a write goes to), `03h` character map select (fonts), `04h` memory mode (bit 3 chain-4) |
| `3CEh` / `3CFh` | graphics controller | `00h` set/reset, `01h` enable set/reset, `02h` colour compare, `03h` rotate and logical operation (AND, OR, XOR), `04h` read map select, `05h` write mode 0–3 and read mode 0–1, `06h` memory map, `07h` colour don't care, `08h` bit mask |
| `3D4h` / `3D5h` | CRTC | `01h` horizontal display end (width), `07h`/`09h`/`12h` vertical display end, scan lines per row, double scan, `0Ah`/`0Bh` text cursor shape, `0Ch`/`0Dh` start address, `11h` bit 7 write protection of `00h`–`07h`, `13h` offset (line length), `14h` doubleword and `17h` byte addressing, `18h` line compare (split screen) |
| `3C0h` / `3C1h` | attribute controller | index/data via the flip-flop; `13h` pel panning |
| `3C2h` / `3CCh` | misc output | stored (write / read) |

Writing a byte to the planes uses the latches (loaded by every read), so `mov al, [es:si]` / `mov [es:di], al` with
write mode 1 (or bit mask 0) copies 4 pixels at once. Not emulated: the horizontal timing, and odd/even addressing in
graphics modes.

## I/O ports

| Port | Device | |
|------|--------|---|
| `00h`–`0Fh`, `81h`–`87h` | 8237 DMA controller | channels 0–3: address, count, mask (`0Ah`), mode (`0Bh`), flip-flop (`0Ch`), page registers (`83h` = channel 1) |
| `20h`, `21h` | 8259 PIC | `20h`: commands, EOI (`20h`), IRR/ISR; `21h`: mask register (bit n = IRQ n) |
| `40h`–`43h` | 8254 PIT | counters 0–2, control word at `43h` (modes 0–5, latch, read-back) |
| `60h` | keyboard | the last scan code (bit 7 set = key released) |
| `61h` | system control | bit 0 = timer 2 gate, bit 1 = speaker on, bit 4 = refresh toggle (~15 µs), bit 5 = timer 2 output |
| `64h` | keyboard controller | bit 0 = a byte is waiting to be read at `60h` |
| `220h`–`22Fh` | Sound Blaster 2.0 DSP | `226h` reset, `22Ah` read, `22Ch` write / status, `22Eh` read status + IRQ acknowledge; `228h`/`229h` OPL2 |
| `330h`, `331h` | MPU-401 MIDI (UART mode) | `330h` data, `331h` status (bit 6 = 0: ready, bit 7 = 0: data to read) / command (`FFh` reset, `3Fh` UART) |
| `388h`, `389h` | OPL2 (AdLib) | `388h` register index / status, `389h` data |
| `3C0h`–`3C5h`, `3CCh`–`3CFh`, `3D4h`/`3D5h` | VGA | see [VGA registers](#vga-registers) |
| `3C6h`–`3C9h` | VGA DAC | see Video |
| `3DAh` | VGA status | bit 3 = vertical retrace |

Other ports read `FFh`; writes to them are ignored.

Each key byte raises IRQ 1. While interrupts are off (`cli`), the PIC holds the request and delivers it after `sti`;
a program that polls the ports with them off instead gets the next byte once it has read this one.

## Protected mode

The CPU can switch to **protected mode** like a 386, for learning how operating systems start: load a GDT with
`lgdt`, set bit 0 of `cr0`, and jump far into a code segment. What it does (step 1 of protected mode):

- Segments from the **GDT**: base, limit (byte or 4 KB granularity) and size: a code segment with the D bit runs
  **32-bit code** (`bits 32`), a stack segment with the B bit uses ESP. Back in real mode (clear bit 0 of `cr0`, then
  a far jump), a segment register load changes only the selector and the base, like on a 386: data segments keep
  their limit (**unreal mode** reaches all 16 MB from real mode), and a program that leaves protected mode from a
  32-bit code segment keeps running **32-bit code in real mode** until it loads a 16-bit code segment again (FASM's
  DOS version without DPMI works that way). Real-mode interrupts use the table that IDTR points to: at 0, unless
  the program moves it with `lidt`.
- Interrupts and exceptions through the **IDT**: 16- and 32-bit interrupt and trap gates (hardware interrupts too,
  with the PIC's vectors). The BIOS and DOS don't work in protected mode.
- The **A20** gate: off at the start (addresses wrap at 1 MB, as DOS programs expect); port `92h` bit 1, the keyboard
  controller (`64h` command `D1h`, then `60h`), or the XMS driver switch it.
- **Exceptions** go through the IDT like on a 386, with their error code and the address of the faulting instruction
  (it can be fixed and restarted): #DE (0), #UD (6, an invalid opcode), #NP (11, a segment or gate not present), #SS
  (12), #GP (13). The checks: selectors (beyond the GDT, the LDT, null in CS/SS, system descriptors, the right segment
  type per register), every memory access against the segment's **limit** (expand-down segments too) and type (no
  writes to code or read-only segments, no reads from execute-only ones), a null selector's use, IDT entries. A fault
  while delivering one is a double fault (#DF, 8); one more is a **triple fault**: a real PC resets, PocketASM stops
  with a message that says what went wrong first (for example *Triple fault (no usable double fault handler): General
  protection: an LDT selector*), and the debugger shows where.
- In real mode an invalid opcode goes to INT 6 if the program hooked it (some detect the CPU that way); otherwise the
  machine stops with a message, which says more than the BIOS's empty handler would.
- **Privilege levels** (rings 0–3, CPL = CS's RPL): segment loads check DPL against CPL and RPL; far jumps and calls
  go to code segments of the same ring (or conforming ones) or through **call gates**, which may call a more privileged
  ring: its stack comes from the **TSS** (`ltr`), with the caller's SS:ESP and the gate's parameters copied there;
  `retf` and `iret` return to an outer ring (with its SS:ESP), and data segment registers it may not use become null.
  Interrupts and exceptions into a more privileged ring switch stacks the same way; `int n` checks the gate's DPL.
  Ring 0 only: `lgdt`, `lidt`, `lldt`, `ltr`, `lmsw`, `clts`, `mov` to/from control and debug registers, `hlt`.
  Above IOPL: `cli`/`sti` raise #GP, `popf`/`iret` leave IF (and outside ring 0 IOPL) alone, and `in`/`out`/`ins`/`outs`
  need the TSS's **I/O permission bitmap** (386 TSS). `lar`, `lsl`, `verr`, `verw`, `arpl` look at descriptors.
- The **LDT** (`lldt`: an LDT descriptor in the GDT): selectors with TI = 1 use it.
- **Task switches** (286 and 386 TSS): a far `jmp` or `call` to a TSS or a task gate, an interrupt or exception
  through a task gate (an error code goes onto the new task's stack), and `iret` with NT set (back along the back link).
  The old task's registers go into its TSS, the new one's come from its TSS (with CR3 and the LDT); `call` and
  interrupts nest (the back link, NT), and the busy bits follow. CR0.TS is set: the next FPU instruction raises #NM
  (7), so a system can switch the FPU's state when it's needed (`clts`).
- **Paging** (CR0.PG, CR3): 4 KB pages through a page directory and page tables, with present, read/write and
  user/supervisor bits (ring 3 is user; CR0.WP makes read-only pages count for ring 0 too); the accessed and dirty bits
  are set. A page fault (#PF, 14) has CR2 = the address and an error code (bit 0: the page was present, 1: a write, 2:
  user). Translations are cached until CR3 is written, `invlpg`, or PG/WP change. The GDT, IDT, LDT and TSS are reached
  through paging too. No 4 MB pages. The debugger's memory view shows physical memory.
- Not (yet): V86 mode.

```nasm
        xor     ebx, ebx
        mov     bx, cs
        shl     ebx, 4                  ; the linear address of offset 0: segment * 16
        add     [gdtr + 2], ebx         ; what needs linear addresses: the GDT,
        add     [jump + 2], ebx         ; and the jump into the flat segment (its address is after 66h EAh)
        cli
        lgdt    [gdtr]
        mov     eax, cr0
        or      al, 1
        mov     cr0, eax
jump:   jmp     dword 08h:pm32
bits 32
pm32:   mov     ax, 10h
        mov     ds, ax
        mov     byte [0B8000h], 'P'     ; flat: the text screen at its linear address
        jmp     $
gdt:    dq      0
        dw      0FFFFh, 0, 9A00h, 0CFh  ; 08h: code, base 0, 4 GB, 32-bit
        dw      0FFFFh, 0, 9200h, 0CFh  ; 10h: data, base 0, 4 GB
gdtr:   dw      $ - gdt - 1
        dd      gdt
```

(In FASM it's `jmp pword 08h:pm32`.) DOS decides which segment a program gets, so it calculates its linear addresses from CS. In the 32-bit code, EBX is still
the start: the variable `x` is at `[ebx + x]`.

## Interrupts and the timer

The **PIT** runs at 1.193182 MHz. Counter 0 drives IRQ 0, 18.2 times per second as set by the BIOS (count 0 = 65536).
Reprogram it for other rates:

```nasm
        mov     al, 36h         ; counter 0, low then high byte, mode 3
        out     43h, al
        mov     ax, 1193        ; 1193182 / 1193 = 1000 Hz
        out     40h, al
        mov     al, ah
        out     40h, al
```

The **PIC** passes the hardware interrupts to the CPU when interrupts are enabled (`sti`):

| IRQ | Vector | Device | Default handler |
|-----|--------|--------|-----------------|
| 0 | `INT 8` | timer | increments the BIOS tick counter, calls `INT 1Ch`, sends the EOI |
| 1 | `INT 9` | keyboard | sends the EOI (the BIOS puts keys into its buffer itself) |
| 7 | `INT 0Fh` | Sound Blaster | masked at start (`in al, 21h` / `and al, 7Fh` / `out 21h, al` to enable) |

A handler of your own must send the **EOI** (`mov al, 20h` / `out 20h, al`) before `iret`, or no further interrupt of
the same or lower priority arrives, as on a real PC. To keep the BIOS working, chain to the old vector instead
(`jmp far [cs:old8]`).

`hlt` waits for the next interrupt (with interrupts disabled it stops the machine: "CPU halted").

### Time

Emulated time follows the instruction counter: `ipf × 70` instructions are one second (see the speed setting). The PIT,
the retrace and the audio all use this clock, so programs behave the same at every speed and in the debugger.

## Sound

All sound sources are mixed and played through the browser (🔊 in the header turns the sound off). Browsers start the
audio only after you click: it starts with the first run or step.

- **PC speaker:** PIT counter 2 (port `42h`, mode 3 = square wave) with bits 0 and 1 of port `61h` set. Toggling bit 1
  directly makes sound too (PWM).
- **Sound Blaster 2.0** at base `220h`, IRQ 7, DMA 1 (also in the environment as `BLASTER=A220 I7 D1 T3`): DSP version
  2.01, direct DAC (command `10h`), 8-bit DMA playback single-cycle (`14h`), auto-init (`48h` block size + `1Ch`) and
  high-speed (`90h`/`91h`), time constant (`40h`), speaker on/off (`D1h`/`D3h`), pause / continue / exit auto-init
  (`D0h`/`D4h`/`DAh`), MIDI write (`38h`) and UART mode (`34h`/`35h`). An IRQ follows each block; acknowledge it by
  reading `22Eh`. See the example *Sound Blaster DMA playback*.
- **OPL2 / AdLib** at `388h`: the YM3812 FM chip (9 channels, 2 operators each) via [ymfm](https://github.com/aaronsgiles/ymfm),
  including the timers used for AdLib detection. A note that is switched off and on again starts again, also when the CPU is so fast
  that both writes come within one sample of the chip. See the example *AdLib FM melody*.
- **MIDI:** bytes written to the MPU-401 (`330h`, after `3Fh` to `331h`) go to the **MIDI out** chosen in **⚙ Settings**:
  *the built-in synth* (a built-in General MIDI synth on its own OPL2, with instruments from Freedoom's GENMIDI), a **MIDI device**
  (Web MIDI, in Chromium-based browsers), or *off*. **MIDI in** passes a device's input to `330h`. See the examples
  *MIDI melody* and *MIDI in monitor + AdLib synth*.
