# BIOS and DOS

Software interrupts whose vector still points to the BIOS run built-in services. You can hook any vector
(INT 21h/25h, or by writing the vector table); a handler of your own then runs instead. Registers not listed as results
are preserved. "CF" is the carry flag returned by the call (1 = error, AX = error code).

## INT 10h: video

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 00h | set video mode | AL = 03h (text) or 13h (320×200×256); bit 7 set = keep the screen | clears the screen, resets the palette |
| 02h | set cursor | DH = row, DL = column | |
| 03h | get cursor | | DH, DL = position, CX = 0607h (shape) |
| 06h | scroll up | AL = lines (0 = clear), BH = attribute, CH/CL – DH/DL = window | |
| 07h | scroll down | as 06h | |
| 08h | read character | | AL = character, AH = attribute at the cursor |
| 09h | write character with attribute | AL = character, BL = attribute, CX = count | cursor doesn't move |
| 0Ah | write character | AL = character, CX = count | keeps the attributes |
| 0Ch | put pixel (mode 13h) | AL = colour, CX = x, DX = y | |
| 0Dh | get pixel (mode 13h) | CX = x, DX = y | AL = colour |
| 0Eh | teletype output | AL = character (7, 8, 10, 13 handled) | scrolls at the bottom (text mode only) |
| 0Fh | get video mode | | AL = mode, AH = 80 columns, BH = 0 |
| 10h | palette | AL = 10h: set one colour (BX = index, DH/CH/CL = r/g/b); 12h: set a block (BX = first, CX = count, ES:DX = r,g,b table); 15h: read one (BX) → DH/CH/CL; 17h: read a block into ES:DX | |
| 13h | write string | AL = mode (bit 0: move the cursor, bit 1: string has attributes), BL = attribute, CX = length, DH/DL = position, ES:BP = string | |

## INT 16h: keyboard

| AH | Function | Result |
|----|----------|--------|
| 00h, 10h | wait for a key | AH = scan code, AL = ASCII (0 for special keys); waits while there's none, interrupts keep running |
| 01h, 11h | key available? | ZF = 1: none; ZF = 0: AX = the key (it stays in the buffer) |
| 02h | shift flags | AL = 0 |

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
| 11h | | equipment: AX = 0021h |
| 12h | | memory size: AX = 640 (KiB) |
| 0 | | divide error: stops the program ("Divide error") unless you hook it |
| 3 | | breakpoint (`int3`): the debugger stops there |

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
| 08h | read a character, no echo | | AL = character |
| 09h | write a string | DS:DX = text ending with `$` | |
| 0Ah | buffered input (a line) | DS:DX = buffer: byte 0 = size, gets byte 1 = count, then the characters and a CR | edits with Backspace, ends with Enter |
| 0Bh | input available? | | AL = FFh yes, 0 no |
| 0Ch | flush input, then AH = AL | AL = 01h, 06h, 07h, 08h or 0Ah | as that function |
| 25h | set interrupt vector | AL = number, DS:DX = handler | |
| 2Ah | get the date | | CX = year, DH = month, DL = day, AL = weekday (0 = Sunday) |
| 2Ch | get the time | | CH = hour, CL = minute, DH = second, DL = 1/100 s |
| 30h | DOS version | | AL = 5, AH = 0 (DOS 5.0) |
| 35h | get interrupt vector | AL = number | ES:BX = handler |
| 48h | allocate memory | | always succeeds (CF = 0) but returns no segment: all memory belongs to the program |
| 49h | free memory | | CF = 0 |
| 4Ah | resize memory | | CF = 0 |
| 4Ch | end the program | AL = exit code | |
| 51h | get the PSP segment | | BX = PSP segment |
| 62h | get the PSP segment | | BX = PSP segment |

Unlisted functions return CF = 1, AX = 1 (invalid function).

### Files

Drive **C:** is a virtual drive kept in your browser; drive **D:** is a folder of your device when you mount one in the
Files tab (Chromium-based browsers; changes are written back to the folder). Names are DOS **8.3** names
(`NAME.EXT`, up to 8 + 3 characters); paths use `\`, like `C:\GAMES\SCORES.DAT`. Each drive has a current directory.
The devices `CON` (console), `NUL`, `PRN` and `AUX` can be opened by name. Handles 0–4 are open at start: standard input,
output, error, AUX and PRN. Up to 20 handles can be open.

| AH | Function | Input | Result |
|----|----------|-------|--------|
| 0Eh | select drive | DL = drive (2 = C:, 3 = D:) | AL = 5 (number of drive letters) |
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
| 5Bh | create a new file | as 3Ch, but fails if it exists | AX = handle, or CF (50h) |
| 6Ch | extended open/create | DS:SI = name, BX = mode, CX = attributes, DX = action (bits 0–3: 0 fail / 1 open / 2 replace if it exists; bits 4–7: 0 fail / 1 create if not) | AX = handle, CX = 1 opened, 2 created, 3 replaced |

Error codes (AX when CF = 1): 1 invalid function, 2 file not found, 3 path not found, 4 too many open files,
5 access denied, 6 invalid handle, 0Ch invalid access mode, 0Fh invalid drive, 10h removing the current directory,
11h not the same drive, 12h no more files, 50h file exists.

### Standard input and output

Standard output (handle 1, and functions 02h, 06h, 09h) goes to the screen and to the console box under it.
Handle 1 can be redirected to a file with 46h; functions 02h and 09h always write to the console.

Standard input (handle 0, and functions 01h, 06h, 07h, 08h, 0Ah, 0Bh) comes from:

- the **Standard input** box in the Run tab, if it's not empty: read like a file (`prog < input.txt`), with the end of
  file after the last character (3Fh returns 0 bytes; 01h/07h/08h return 1Ah);
- otherwise **the keyboard**: 3Fh on handle 0 and 0Ah read a whole line with editing (Backspace) and echo; 3Fh returns
  it with CR LF.

### The PSP and the environment

A `.COM` program's PSP (at `CS:0`, 256 bytes) holds `INT 20h` at offset 0, the environment segment at 2Ch, and the
command line at 80h: the length, then the text (starting with a space) and a CR. The **Command line** field in the Run
tab fills it. The environment contains `BLASTER=A220 I7 D1 T3` and `COMSPEC=C:\COMMAND.COM`.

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
