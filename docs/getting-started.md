# Getting started

## Your first program

The editor starts with *Hello, DOS*. A minimal DOS program looks like this:

```nasm
org 100h                ; a .COM program starts at offset 100h
bits 16

start:
        mov     dx, msg         ; DS:DX = the text
        mov     ah, 09h         ; DOS: print a $-terminated string
        int     21h
        ret                     ; back to DOS

msg     db 'Hello, world!', 13, 10, '$'
```

Press **▶ Run** (or **Ctrl+Enter**). PocketASM assembles the program, loads it and runs it. Errors appear under the
editor with their line number; tap one to jump there.

**Check** only assembles. The status line shows the size and the `org`.

## The screen and the keyboard

The Run tab shows the emulated screen: text mode at the start, VGA mode 13h after `mov ax, 13h` / `int 10h`. Text that a
program writes with DOS functions also appears in the console box under the screen, which keeps more lines than the
screen and can be copied.

To type into a running program, click (or tap) the screen first, then type. On phones, the on-screen keys under the
screen give you the arrows, Space, Enter, Esc, Y and N.

## Speed

The speed list in the Run tab sets how many instructions run per emulated video frame:

| Setting | Instructions per frame (70 per second) | Like |
|---------|------|------|
| Slow | 2,000 | a very slow PC |
| Normal | 20,000 | about a 286 |
| Fast | 100,000 | a 486 |
| Turbo | 500,000 | a Pentium |
| Slow-mo | 20,000, but the whole machine runs 20× slower | watching the code execute |

Programs that wait for the vertical retrace or the timer run at the same pace at every setting; only the work between
the frames gets faster.

## Files, input and the command line

- The **Files** tab shows drive C:, which programs can read and write with the DOS file functions. Upload files there,
  or mount a folder of your device as drive D: (in Chromium-based browsers). See [BIOS and DOS](bios-dos.md#files).
- **Command line** (Run tab) is passed to the program like arguments in DOS (in the PSP at offset 80h).
- **Standard input** (Run tab) is read by the program like a redirected file (`prog < input.txt`). When it's empty,
  standard input is the keyboard.

## Syntax: NASM or FASM

The NASM/FASM list in the Code tab chooses the assembler syntax. When you switch to FASM, PocketASM offers to convert
the current program. The built-in examples and snippets are shown in the selected syntax. See [Assembler](assembler.md).

## Saving your work

Your program is kept in the browser and restored the next time. **Save** (Ctrl+S) writes it to a file: in
Chromium-based browsers and the installed app back to the file you opened, elsewhere as a download. **Open** (Ctrl+O)
loads a file.

PocketASM can be installed as an app (*Add to Home Screen*, or the install button in the address bar). It then works
offline and can open `.asm` files.

## Settings and themes

The **⚙** button in the header opens the settings. *Theme* chooses the colours: **System** follows the light or dark
setting of your device, or pick **Dark**, **Light** or **Blue** (in the style of the blue DOS IDEs). The emulated screen
stays black in every theme, like a monitor. The choice is kept in this browser.
