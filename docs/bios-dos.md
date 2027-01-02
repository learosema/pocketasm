# BIOS and DOS

Software interrupts whose vector still points to the BIOS run built-in services. You can hook any vector
(INT 21h/25h, or by writing the vector table); a handler of your own then runs instead. Registers not listed as results
are preserved. "CF" is the carry flag returned by the call (1 = error, AX = error code).

## INT 10h: video

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 00h | set video mode | AL = mode: 00h–03h, 07h (text), 04h–06h (CGA), 0Dh–12h (EGA/VGA, 16 colours), 13h (256 colours), see [the modes](machine.md#video); bit 7 set = keep the screen | clears the screen, resets the registers, the palette and the fonts; another AL: nothing changes |
| 01h | cursor shape | CH = first scan line (bit 5 set: no cursor), CL = last scan line | |
| 02h | set cursor | DH = row, DL = column | |
| 03h | get cursor | | DH, DL = position, CX = shape (CH, CL as for 01h) |
| 05h | select the active page (text modes) | AL = page (0–7) | the CRTC start address; 0040:004E and 0040:0062 |
| 06h | scroll up | AL = lines (0 = clear), BH = attribute (mode 13h: colour), CH/CL – DH/DL = window | |
| 07h | scroll down | as 06h | |
| 08h | read character | | AL = character, AH = attribute at the cursor. Graphics modes: AL = the character whose glyph matches the cell (0 if none) |
| 09h | write character with attribute | AL = character, BL = attribute (graphics modes: colour; bit 7 XORs, except in mode 13h), CX = count | cursor doesn't move; continues on the next rows |
| 0Ah | write character | AL = character, CX = count (graphics modes: BL = colour) | keeps the attributes |
| 0Bh | CGA palette | BH = 0: BL = background colour (text: the border), bit 4 = bright foregrounds; BH = 1: BL = palette (0: green, red, brown; 1: cyan, magenta, white) | sets the attribute controller's palette |
| 0Ch | put pixel (graphics modes) | AL = colour (bit 7: XOR, except in mode 13h), CX = x, DX = y | with 256 colours, an x past the right edge goes on in the lines below |
| 0Dh | get pixel (graphics modes) | CX = x, DX = y | AL = colour |
| 0Eh | teletype output | AL = character (7, 8, 10, 13 handled); graphics modes: BL = colour | scrolls at the bottom |
| 0Fh | get video mode | | AL = mode, AH = columns, BH = the active page |
| 10h | palette | AL = 00h: attribute palette register BL = BH; 01h: border = BH; 02h: all 16 + border from ES:DX; 03h: BL = 1 blinking, 0 bright backgrounds; 07h: BH = register BL; 08h: BH = border; 09h: all 17 to ES:DX; 10h: set one DAC colour (BX = index, DH/CH/CL = r/g/b); 12h: set a block (BX = first, CX = count, ES:DX = r,g,b table); 13h: colour pages (BL = 0: BH = mode, 1: BH = page); 15h: read one (BX) → DH/CH/CL; 17h: read a block into ES:DX; 1Ah: BL = paging mode, BH = page | |
| 11h | fonts | AL = subfunction, see [INT 10h AH=11h: fonts](#int-10h-ah11h-fonts) | |
| 12h | alternate select | BL = 10h: EGA information; BL = 30h–36h: settings (accepted, nothing changes) | 10h: BH = 0 (colour), BL = 3 (256 KB), CL = 09h (switches); 30h–36h: AL = 12h |
| 13h | write string | AL = mode (bit 0: move the cursor, bit 1: string has attributes), BL = attribute (mode 13h: colour), CX = length, DH/DL = position, ES:BP = string | |
| 4Fh | VESA BIOS extensions (VBE 2.0) | AL = 00h–09h, see [VESA](#vesa-vbe) | AX = 004Fh: done, 014Fh: failed, 034Fh: not in this mode |
| 1Ah | display combination code | AL = 00h read, 01h set | AL = 1Ah; read: BL = 08h (VGA, colour display), BH = 00h (none) |
| 1Bh | functionality and state information | BX = 0, ES:DI = a 64-byte buffer | AL = 1Bh; the buffer gets the state (mode, columns, cursor, rows, character height, colours, …) and a far pointer to the static functionality table in the video BIOS (C000:0080) |

## VESA (VBE)

The video BIOS has the VESA BIOS extensions 2.0 for these modes, with 4 MB of video memory. Programs reach it
through a 64 KB window at `A000:0000`, or all at once as a linear frame buffer at `E0000000h`:

| Mode | Size | Colours | Pages |
|------|------|---------|-------|
| 100h | 640 × 400 | 256 | 16 |
| 101h | 640 × 480 | 256 | 13 |
| 103h | 800 × 600 | 256 | 8 |
| 105h | 1024 × 768 | 256 | 5 |
| 107h | 1280 × 1024 | 256 | 3 |
| 10Dh, 10Eh | 320 × 200 | 32,768 (15 bits), 65,536 (16 bits) | 32 |
| 10Fh | 320 × 200 | 16.8 million (32 bits) | 16 |
| 110h, 111h | 640 × 480 | 32,768, 65,536 | 6 |
| 112h | 640 × 480 | 16.8 million | 3 |
| 113h, 114h | 800 × 600 | 32,768, 65,536 | 4 |
| 115h | 800 × 600 | 16.8 million | 2 |
| 116h, 117h | 1024 × 768 | 32,768, 65,536 | 2 |
| 118h | 1024 × 768 | 16.8 million | 1 |
| 119h, 11Ah | 1280 × 1024 | 32,768, 65,536 | 1 |

| AX | Function | Input | Result |
|----|----------|-------|--------|
| 4F00h | controller information | ES:DI = 256 bytes (512 with "VBE2" in the first 4) | "VESA", version 0200h, the mode list, 64 × 64 KB, OEM/vendor/product strings |
| 4F01h | mode information | CX = mode, ES:DI = 256 bytes | attributes, window A (64 KB at A000h, 64 KB granularity, WinFuncPtr), bytes per line, size, bits per pixel (8, 15, 16 or 32), packed pixels or direct colour with the positions of red, green and blue, the address of the linear frame buffer (at offset 28h) |
| 4F02h | set mode | BX = mode (from the table, or a VGA mode below 100h); bit 15 = keep the memory, bit 14 = use the linear frame buffer | the window and the frame buffer work with and without bit 14 |
| 4F03h | current mode | | BX = mode (with bit 14 if it was set) |
| 4F04h | save and restore the state | DL = 0: get the size, 1: save to ES:BX, 2: restore from ES:BX; CX = which parts: bit 0 the VGA's registers, 1 the BIOS data area, 2 the palette, 3 the VESA mode | DL = 0: BX = size in 64-byte blocks (17 for all parts); the video memory isn't part of it |
| 4F05h | bank (window A) | BH = 0: set to DX (in 64 KB), BH = 1: get → DX | also as a far call: the mode information's WinFuncPtr |
| 4F06h | logical line length | BL = 0: CX pixels, 1: get, 2: CX bytes, 3: get the maximum | BX = bytes, CX = pixels, DX = lines |
| 4F07h | display start | BL = 00h/80h: CX = first pixel, DX = first line; 01h: get → CX, DX | scrolling and page flipping |
| 4F08h | DAC width | BL = 0: set to BH = 6 or 8 bits, 1: get | BH = the width now. 8 bits only in the 256-colour VESA modes; a new mode starts with 6. High colour: AX = 034Fh (no palette) |
| 4F09h | palette | BL = 00h/80h set, 01h get; CX = count, DX = first, ES:DI = entries of blue, green, red, 0 | values 0–63, or 0–255 with an 8-bit DAC |

Pixels go through the window: pixel (x, y) is byte `n = y × bytes per line + x` (15 and 16 bits: `+ 2 × x`, 32 bits: `+ 4 × x`) of the video memory, in bank `n >> 16` at
`A000:(n & FFFFh)`. INT 10h AH=0Ch/0Dh and text output (8×16 font, 8×8 with 200 lines) work in these modes too.

**High colour:** a pixel is a word with its own colour, without a palette: 5 bits red, 5 green, 5 blue (15 bits, the
top bit is unused) or 5 red, 6 green, 5 blue (16 bits), blue in the lowest bits. The BIOS's pixels and text take a colour
number 0–255 and draw the colour the palette has for it; AH=0Dh returns the low byte of the pixel. With 16.8 million
colours a pixel is a doubleword (`00RRGGBBh`): 8 bits each for red, green and blue, the top byte is unused. Some old
cards have 3 bytes per pixel in these modes, so check the bits per pixel that 4F01h returns.

**Linear frame buffer:** byte `n` of the video memory is at the address `E0000000h + n`, without switching banks. That's
beyond what real mode reaches, so it takes protected mode or unreal mode, with A20 on. Set the mode in real mode first
(the BIOS doesn't work in protected mode), and take the address from 4F01h instead of counting on `E0000000h`: other
computers have it elsewhere. Code can't run from there.

**VGA detection:** the machine answers like an IBM VGA with 256 KB: 1Ah, 12h/10h and 1Bh above, the video BIOS ROM at
C000:0000 (signature 55h AAh, " IBM VGA" at C000:001E) and the EGA/VGA bytes of the BIOS data area (0040:0087h–008Ah).

**Text in graphics modes:** the BIOS draws characters into the graphics screen with the font INT 43h points to (8×8 in
the 200-line modes, so 40 × 25 characters in mode 13h; 8×14 at 350 lines; 8×16 at 480 lines, 80 × 30). Foreground pixels
get the colour, the rest of the cell is set to 0 (with bit 7 of the colour, outside mode 13h, the foreground is XORed
instead). AH=09h, 0Ah, 0Eh, 13h and DOS output (INT 21h 02h, 06h, 09h, 40h to the screen, in colour 7) all work, and the
screen scrolls up at the bottom. There is no cursor in graphics modes.

## INT 10h AH=11h: fonts

The VGA has room for 8 fonts of 256 characters (blocks 0–7) in its character generator RAM. Text mode draws with block 0
unless AL=03h selects others. The ROM fonts (code page 437, the original IBM VGA glyphs) are 8×8, 8×14 and 8×16.

| AL | Function | Input | Result |
|----|----------|-------|--------|
| 00h | load a user font | ES:BP = glyphs, CX = count, DX = first character, BL = block, BH = bytes per character | text mode shows changed glyphs at once |
| 10h | load a user font and activate it | as 00h | text mode: 400 / BH rows (BH = 8: 80×50, 14: 80×28) |
| 01h | load the 8×14 ROM font | BL = block | |
| 11h | load and activate the 8×14 ROM font | BL = block | 80×28 |
| 02h | load the 8×8 ROM font | BL = block | |
| 12h | load and activate the 8×8 ROM font | BL = block | 80×50 |
| 04h | load the 8×16 ROM font | BL = block | |
| 14h | load and activate the 8×16 ROM font | BL = block | 80×25 |
| 03h | select the blocks | BL = character map select: bits 0, 1, 4 = block for attribute bit 3 = 0; bits 2, 3, 5 = block for bit 3 = 1 | 512 characters on screen when they differ |
| 20h | set INT 1Fh (8×8 graphics font, characters 128–255) | ES:BP = table | |
| 21h | set INT 43h (graphics font) | ES:BP = table, CX = bytes per character, BL = rows (0: DL, 1: 14, 2: 25, 3: 43) | mode 13h text uses this font |
| 22h | INT 43h = ROM 8×14 | BL = rows, as 21h | |
| 23h | INT 43h = ROM 8×8 | BL = rows, as 21h | |
| 24h | INT 43h = ROM 8×16 | BL = rows, as 21h (mode 13h: 2 = 12 rows fit) | |
| 30h | font information | BH = 0: INT 1Fh, 1: INT 43h, 2: ROM 8×14, 3: ROM 8×8, 4: ROM 8×8 characters 128–255, 6: ROM 8×16 | ES:BP = the font, CX = bytes per character, DL = rows - 1 |

The ROM fonts are at `C000:0100` (8×16), `C000:1100` (8×14) and `C000:1F00` (8×8, 256 characters); the first half of the
8×8 font is also at `F000:FA6E`, where the PC BIOS keeps it.

## INT 16h: keyboard

| AH | Function | Result |
|----|----------|--------|
| 00h, 10h | wait for a key | AH = scan code, AL = ASCII (0 for special keys); waits while there's none, interrupts keep running |
| 01h, 11h | key available? | ZF = 1: none; ZF = 0: AX = the key (it stays in the buffer) |
| 02h | shift flags | AL: bit 0 right Shift, 1 left Shift, 2 Ctrl, 3 Alt held down (also at 0040:0017). Shift, Ctrl and Alt alone don't go into the key buffer |

## INT 1Ah: time

| AH | Function | Result |
|----|----------|--------|
| 00h | read the tick counter | CX:DX = ticks since start (18.2 per second), AL = midnight flag (then cleared) |
| 01h | set the tick counter | CX:DX = ticks |
| 02h | real-time clock: time | CH = hours, CL = minutes, DH = seconds (BCD), CF = 0 |
| 04h | real-time clock: date | CH = century, CL = year, DH = month, DL = day (BCD), CF = 0 |

## Other BIOS interrupts

| INT | AH | Function |
|-----|----|----------|
| 15h | 86h | wait CX:DX microseconds (emulated time; interrupts keep running); other functions return CF = 1 |
| 15h | 87h | copy CX words between physical addresses: ES:SI = a GDT whose descriptors at +10h (source) and +18h (destination) hold the 24-bit (or 32-bit) base |
| 15h | 88h | extended memory in KB: 0 while the XMS or EMS driver owns it (the default), else AX = 15360 |
| 2Fh | AX = 4300h, 4310h | XMS driver: installed (AL = 80h); its entry point in ES:BX (see [XMS](#xms-and-ems)) |
| 67h | | EMS driver (see [EMS](#xms-and-ems)) |
| 33h | | mouse driver (see [INT 33h: mouse](#int-33h-mouse)) |
| 11h | | equipment: AX = 0021h |
| 12h | | memory size: AX = 640 (KiB) |
| 20h | | end the program (like INT 21h/4Ch with exit code 0) |
| 27h | | end and stay resident: DX = bytes to keep from the PSP (rounded up to paragraphs) |
| 0 | | divide error: stops the program ("Divide error") unless you hook it |
| 3 | | breakpoint (`int3`): the debugger stops there |

## INT 33h: mouse

A Microsoft-compatible mouse driver is always there (INT 33h's vector doesn't point to an IRET). The mouse follows the
pointer over the screen (on phones: the screen is a touchpad; tap to click, two-finger tap for a right click; see
[the screen and the keyboard](getting-started.md#the-screen-and-the-keyboard)). Once a program has
reset or read the mouse, capturing the input (a click on the screen) also locks the pointer: then the mouse moves without limits,
for games that read the movement (0Bh). Ctrl+Alt gives the pointer back. The cursor is drawn over the picture by
PocketASM; it never changes video memory.

Coordinates are virtual like the real driver's: 640 × 200 in text mode (multiples of 8: x / 8 is the column) and in
mode 13h (x / 2 is the pixel); the real size in other modes.

| AX | Function | Input | Result |
|----|----------|-------|--------|
| 0000h, 0021h | reset | | AX = FFFFh (installed), BX = 2 buttons; the cursor hidden in the middle |
| 0001h / 0002h | show / hide the cursor | | (a counter, like the real driver: show after two hides needs two shows) |
| 0003h | position and buttons | | BX = buttons (bit 0 left, 1 right, 2 middle), CX = x, DX = y |
| 0004h | set the position | CX = x, DX = y | |
| 0005h / 0006h | presses / releases since the last call | BX = button (0 left, 1 right, 2 middle) | AX = buttons, BX = count, CX/DX = where the last one was |
| 0007h / 0008h | horizontal / vertical range | CX = min, DX = max | |
| 0009h | graphics cursor | BX/CX = hot spot, ES:DX = 16 AND words, then 16 XOR words | |
| 000Ah | text cursor | BX = 0, CX = AND mask, DX = XOR mask (on the cell's character and attribute) | |
| 000Bh | movement since the last call | | CX, DX = mickeys |
| 000Ch | event handler | CX = events (bit 0 moved, 1/2 left pressed/released, 3/4 right, 5/6 middle), ES:DX = far procedure | |
| 000Fh | mickeys per 8 pixels | CX = horizontal (8), DX = vertical (16) | |
| 0014h | swap the event handler | like 000Ch | CX, ES:DX = the old one |
| 0015h–0017h | size of the driver state; save it to / restore it from ES:DX | | BX = size |
| 001Ah / 001Bh | set / get the sensitivity | BX, CX, DX | |
| 001Dh / 001Eh | set / get the display page | BX | |
| 001Fh / 0020h | disable / enable the driver | | |
| 0024h | version | | BX = 0805h, CH = 4 (PS/2) |
| 0026h | largest coordinates | | CX = x, DX = y |

**Event handlers** are called like an interrupt, when the CPU accepts interrupts (IF = 1), with AX = the events that
happened, BX = buttons, CX/DX = position and SI/DI = the mickey counters. They end with `retf`; the registers are saved
around them. The debugger can step into them.

## INT 21h: DOS

DOS functions read standard input and write standard output: see [Standard input and output](#standard-input-and-output).

### Console, program, system

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 00h | end the program | | |
| 01h | read a character with echo | | AL = character (from standard input; waits for a key) |
| 02h | write a character | DL = character | |
| 06h | direct console I/O | DL = FFh: read without waiting; otherwise write DL | read: ZF = 0 and AL = character, or ZF = 1 |
| 07h | read a character, no echo | | AL = character |
| 08h | read a character, no echo | | AL = character. An extended key (arrows, F1…) comes as two: 00h, then its scan code with the next call (also 01h, 06h, 07h) |
| 09h | write a string | DS:DX = text ending with `$` | |
| 0Ah | buffered input (a line) | DS:DX = buffer: byte 0 = size, gets byte 1 = count, then the characters and a CR | edits with Backspace, ends with Enter |
| 0Bh | input available? | | AL = FFh yes, 0 no |
| 0Ch | flush input, then AH = AL | AL = 01h, 06h, 07h, 08h or 0Ah | as that function |
| 25h | set interrupt vector | AL = number, DS:DX = handler | |
| 2Ah | get the date | | CX = year, DH = month, DL = day, AL = weekday (0 = Sunday) |
| 2Ch | get the time | | CH = hour, CL = minute, DH = second, DL = 1/100 s |
| 30h | DOS version | | AL = 5, AH = 0 (DOS 5.0) |
| 35h | get interrupt vector | AL = number | ES:BX = handler |
| 37h | switch character | AL = 00h get, 01h set | DL = `/`; setting it changes nothing |
| 31h | end and stay resident (TSR) | AL = exit code, DX = paragraphs to keep (from the PSP) | see [Memory and programs](#memory-and-programs) |
| 48h | allocate memory | BX = paragraphs | AX = segment; or CF = 1, AX = 8 and BX = the largest free block |
| 49h | free memory | ES = segment | CF = 1, AX = 9: not a block |
| 4Ah | resize memory | ES = segment, BX = paragraphs | CF = 1, AX = 8 and BX = the most it can have |
| 4Bh | run a program (EXEC) | AL = 00h, DS:DX = file name, ES:BX = parameter block | returns when the program ends; CF = 1, AX = 2 (not found), 8 (not enough memory), 0Bh (bad format) |
| 4Bh | load a program without running it (debuggers) | AL = 01h, DS:DX = file name, ES:BX = parameter block | its SS:SP at ES:BX+0Eh, CS:IP at +12h; its PSP is the current one |
| 4Bh | load an overlay | AL = 03h, DS:DX = file name, ES:BX = load segment, relocation factor | |
| 4Ch | end the program | AL = exit code | |
| 4Dh | return code of the last program | | AL = its exit code, AH = 0 (ended) or 3 (stayed resident) |
| 50h | set the current PSP | BX = PSP segment | (DOS-level: which program's PSP 51h/62h report and 4Ch ends) |
| 51h | get the PSP segment | | BX = PSP segment of the running program |
| 52h | list of lists | | ES:BX; the word at ES:[BX-2] is the first memory block's segment |
| 58h | allocation strategy for 48h | AL = 00h get, 01h set BX: 0 first fit, 1 best fit, 2 last fit (the end of the last block that fits) | AX = strategy. AL = 02h, 03h (upper memory link): there are no upper memory blocks in DOS's chain (AL = 0; linking them fails) |
| 55h | create a child PSP | DX = segment for it, SI = its memory top | a copy of the current PSP (parent = the current one), now the current PSP; when that "program" ends (4Ch), DOS goes to the terminate address in it (PSP:0Ah) with the parent current again (program loaders like Second Reality's use this) |
| 62h | get the PSP segment | | BX = PSP segment of the running program |

Unlisted functions return CF = 1, AX = 1 (invalid function).

### Files

Drive **C:** is the [project](projects.md) (in the browser, or a folder of your device); `pasm.json` can make folders of
the project more drives (`"drives": { "D": "assets" }`). What a program writes is saved in the project. Names are DOS **8.3** names
(`NAME.EXT`, up to 8 + 3 characters); paths use `\`, like `C:\GAMES\SCORES.DAT`. Each drive has a current directory.
A program starts in **its own folder** (for `games/tetris/tetris.asm`: `C:\GAMES\TETRIS`), so it opens the files next to
it by their bare names; `pasm.json` `run.cwd` sets another folder.
The devices `CON` (console), `NUL`, `PRN` and `AUX` can be opened by name. Handles 0–4 are open at start: standard input,
output, error, AUX and PRN. Up to 20 handles can be open.

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 0Eh | select drive | DL = drive (2 = C:, 3 = D:) | AL = number of drive letters: 5 (up to E:), or more if there is a drive after E: |
| 19h | current drive | | AL = drive (2 = C:) |
| 1Ah | set the DTA | DS:DX = 43-byte buffer for find first/next | |
| 2Fh | get the DTA | | ES:BX |
| 36h | free disk space | DL = drive (0 = current) | AX = sectors per cluster, BX = free clusters, CX = bytes per sector, DX = clusters; AX = FFFFh: no such drive |
| 39h | make directory | DS:DX = path | CF |
| 3Ah | remove directory | DS:DX = path (must be empty, not the current directory) | CF |
| 3Bh | change directory | DS:DX = path | CF |
| 3Ch | create a file (or truncate it) | DS:DX = name, CX = attributes | AX = handle, or CF |
| 3Dh | open a file | DS:DX = name, AL = 0 read, 1 write, 2 both | AX = handle, or CF |
| 3Eh | close | BX = handle | CF |
| 3Fh | read | BX = handle, CX = count, DS:DX = buffer | AX = bytes read (0 = end of file) |
| 40h | write | BX = handle, CX = count (0: truncate/extend the file at the position), DS:DX = data | AX = bytes written |
| 41h | delete a file | DS:DX = name | CF |
| 42h | move the file position | BX = handle, AL = 0 from the start, 1 from the position, 2 from the end; CX:DX = offset | DX:AX = new position |
| 43h | attributes | AL = 0 get (→ CX) / 1 set (CX); DS:DX = name | CF |
| 44h | IOCTL | AL = 00h: device info of handle BX → DX (bit 7 = device); 06h/07h: ready → AL = FFh; 08h: removable → AX = 1 (no) | CF |
| 45h | duplicate a handle | BX = handle | AX = new handle (shares the position) |
| 46h | force duplicate | BX = handle, CX = handle that becomes a copy (e.g. 1 to redirect standard output) | CF |
| 47h | current directory | DL = drive (0 = current), DS:SI = 64-byte buffer | the path without drive and leading `\` |
| 4Eh | find first | DS:DX = pattern (`*` and `?`, e.g. `*.TXT`), CX = attributes (10h = include directories) | result in the DTA: 15h attribute, 16h time, 18h date, 1Ah size, 1Eh name |
| 4Fh | find next | | as 4Eh; CF and AX = 12h: no more files |
| 56h | rename / move | DS:DX = old name, ES:DI = new name (same drive) | CF |
| 57h | file date and time | BX = handle; AL = 0 get (→ CX time, DX date) / 1 set | CF |
| 60h | canonical name | DS:SI = path, ES:DI = 128 bytes | the full path with drive, without `.` and `..`, in capitals; `*` becomes `?`s. The file needn't exist |
| 5Bh | create a new file | as 3Ch, but fails if it exists | AX = handle, or CF (50h) |
| 6Ch | extended open/create | DS:SI = name, BX = mode, CX = attributes, DX = action (bits 0–3: 0 fail / 1 open / 2 replace if it exists; bits 4–7: 0 fail / 1 create if not) | AX = handle, CX = 1 opened, 2 created, 3 replaced |

Error codes (AX when CF = 1): 1 invalid function, 2 file not found, 3 path not found, 4 too many open files,
5 access denied, 6 invalid handle, 0Ch invalid access mode, 0Fh invalid drive, 10h removing the current directory,
11h not the same drive, 12h no more files, 50h file exists.

### Standard input and output

Standard output (handle 1, and functions 02h, 06h, 09h) goes to the screen and to the console box under it.
A program can point handle 1 somewhere else (46h, or closing it and opening a file): then these functions write there,
as with `prog > out.txt`. The same goes for handle 0 and the input functions (01h, 06h, 07h, 08h, 0Ah, 0Bh).

Unless a program redirected it, standard input (handle 0, and functions 01h, 06h, 07h, 08h, 0Ah, 0Bh) comes from:

- the **Standard input** file chosen in **⚙ Settings** (`pasm.json` `run.stdin`), if there is one: read like a redirected
  file (`prog < input.txt`), with the end of file after the last character (3Fh returns 0 bytes; 01h/07h/08h return 1Ah);
- otherwise **the keyboard**: 3Fh on handle 0 and 0Ah read a whole line with editing (Backspace) and echo; 3Fh returns
  it with CR LF.

### Memory and programs

Conventional memory (up to `9FFFh`) is a chain of memory blocks, each with a 16-byte header (MCB) in the paragraph
before it: `'M'` (or `'Z'` for the last), the owner's PSP segment (0 = free), the size in paragraphs, and from offset 8
the owner's name. A `.COM` program gets the largest free block, an `.exe` what its header asks for (most ask for
everything). To allocate memory with 48h, a program first shrinks its own block with 4Ah (`ES` = its PSP).

**EXEC (4Bh, AL = 00h)** runs another program and returns when it ends. The parameter block at ES:BX: the environment
segment (0 = a copy of yours), a far pointer to the command line (length byte, text, CR), and two FCB pointers (not
used). The new program gets a copy of the environment with its own path, the DTA at its PSP:80h, and its own handle
table: a copy of yours (the files share their position), without the files you opened with bit 7 of the open mode set
(private). When it ends, its files are closed; yours stay open. A program that stays resident keeps its files.
Memory for it must be free, so shrink your block first. After it ends, 4Dh gives its exit code.

**4Bh with AL = 01h** loads the program the same way but doesn't start it: the parameter block gets its SS:SP (at
0Eh, with the initial AX on its stack) and CS:IP (at 12h), and its PSP becomes the current one (51h). A debugger then
switches to its stack and jumps to CS:IP; when the program ends, your program continues after the INT 21h, as with
AL = 00h.

**TSRs:** 31h (or INT 27h with DX = bytes from the PSP) ends a program but keeps DX paragraphs of it in memory, with the
interrupt vectors it hooked. The `autoexec` setting of the [project](projects.md#pasmjson) runs programs like
`SOUND.COM` before yours, as an `AUTOEXEC.BAT` would: each one must end or stay resident by itself.

### XMS and EMS

The machine has 16 MB of RAM: 15 MB above the first MB. Two drivers hand it out, as HIMEM.SYS and EMM386 did: by
default **XMS** with 11,200 KB and **EMS** with 4 MB (after the 64 KB HMA); `pasm.json`
`"memory": { "xms": 8192, "ems": 4096 }` (KB, together at most 15,296;
0 = no driver) changes that.

**XMS 3.0:** INT 2Fh AX=4300h returns AL = 80h, AX=4310h the driver's entry point in ES:BX. Call it with
`call far [entry]` and AH = the function:

| AH | Function | Input | Result (AX = 1: done; AX = 0: error in BL) |
|----|----------|-------|--------|
| 00h | version | | AX = 0300h, DX = 1 (the HMA exists) |
| 01h / 02h | request / release the HMA (FFFF:0010–FFFF:FFFF) | DX = bytes wanted | BL = 91h: in use; 93h: not requested |
| 03h–07h | A20 line | | AX = 1 (addresses above 1 MB go through the driver) |
| 08h / 88h | free memory | | AX (EAX) = largest block, DX (EDX) = all free, in KB |
| 09h / 89h | allocate a block | DX (EDX) = KB | DX = handle |
| 0Ah | free a block | DX = handle | BL = ABh: it's locked |
| 0Bh | move | DS:SI = length (dd, even), source handle (dw), offset (dd), destination handle, offset; handle 0: the offset is a real-mode segment:offset | |
| 0Ch / 0Dh | lock / unlock | DX = handle | lock: DX:BX = the block's physical address (from 110000h) |
| 0Eh / 8Eh | handle info | DX = handle | BH = lock count, BL (CX) = free handles, DX (EDX) = size in KB |
| 0Fh / 8Fh | resize | DX = handle, BX (EBX) = KB | an unlocked block may move |

| 10h | request an upper memory block | DX = paragraphs | BX = segment, DX = size; BL = B0h: too big (DX = the largest), B1h: none left |
| 11h | release an upper memory block | DX = segment | BL = B2h: not a block |
| 12h | resize an upper memory block (in place) | DX = segment, BX = paragraphs | BL = B0h: too big (DX = the most it can get) |

Upper memory blocks come from C800h–DFFFh (96 KB, between the video BIOS and the EMS page frame). The HMA is reached
with the A20 line on (03h).

**EMS 4.0:** INT 67h with AH = the function; AH = 0 on return means done, otherwise it's the error (80h–A4h). Programs
find the driver by its name `EMMXXXX0` at offset 0Ah of INT 67h's segment, or by opening the device `EMMXXXX0`.
The page frame is at **E000h**: four 16 KB windows (physical pages 0–3 at E000h, E400h, E800h, EC00h).

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 40h | status | | |
| 41h | page frame | | BX = E000h |
| 42h | page counts | | BX = free pages, DX = all pages |
| 43h | allocate | BX = pages | DX = handle |
| 44h | map a page | AL = physical page, BX = logical page (FFFFh = unmap), DX = handle | |
| 45h | free a handle | DX = handle | |
| 46h | version | | AL = 40h |
| 47h / 48h | save / restore the mapping | DX = handle | |
| 4Bh, 4Ch, 4Dh | number of handles; pages of handle DX; all handles' pages to ES:DI | | BX |
| 4Eh, 4Fh | get (AL = 0, ES:DI) / set (AL = 1, DS:SI) the mapping; AL = 3: its size | | |
| 50h | map several pages | AL = 0 (physical page numbers) or 1 (segments), DS:SI = pairs, CX = count, DX = handle | |
| 51h | resize | DX = handle, BX = pages | BX = pages |
| 53h, 54h | handle names: get/set (8 bytes); list (AL = 0), find by name (AL = 1, DX = handle), count (AL = 2) | | |
| 57h | move (AL = 0) or exchange (AL = 1) a region | DS:SI = length (dd), then source and destination: type (0 conventional, 1 EMS), handle, offset, segment or logical page | |
| 58h | the frame's windows | AL = 0: ES:DI = (segment, page) × 4 | CX = 4 |
| 59h | AL = 1: raw page counts | | BX = free, DX = all |
| 5Ah | allocate (0 pages allowed) | BX = pages | DX = handle |

### The PSP and the environment

A `.COM` program's PSP (at `CS:0`, 256 bytes) holds `INT 20h` at offset 0, the environment segment at 2Ch, and the
command line at 80h: the length, then the text (starting with a space) and a CR. The **Command line** in **⚙ Settings**
(`pasm.json` `run.args`) fills it. The environment contains `BLASTER=A220 I7 D1 T3` and `COMSPEC=C:\COMMAND.COM`,
followed (after the empty string and the word 1) by the program's own path, e.g. `C:\GAMES\TETRIS\TETRIS.COM`: the
`.COM`/`.EXE` file itself, the `output` file, or the source file's name with `.COM`/`.EXE`.

## BIOS data area

| Address | Size | Content |
|---------|------|---------|
| `0040:0010` | word | equipment (0021h) |
| `0040:0013` | word | memory size in KiB (640) |
| `0040:0049` | byte | video mode |
| `0040:004A` | word | screen columns |
| `0040:0063` | word | CRT controller port (3D4h) |
| `0040:006C` | dword | timer ticks since start, 18.2 per second (updated by INT 8) |
| `0040:0070` | byte | midnight flag |
| `0040:0084` | byte | screen rows − 1 (24) |
