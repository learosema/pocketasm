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

The editor assembles the program a moment after each change, so errors show up while you type. The status line shows
the size and the `org`.

## The screen and the keyboard

The Run tab shows the emulated screen: text mode at the start, VGA mode 13h after `mov ax, 13h` / `int 10h`. On a
phone, **▶ Run** opens a screen of its own for this, with the debugger below it; the back arrow (or the phone's back
button) pauses the program and returns to the code. Text that a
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

- The project is drive C:: programs read and write its files with the DOS file functions. Add files in the explorer
  (the **Files** tab). See [Projects](projects.md) and [BIOS and DOS](bios-dos.md#files).
- **Command line** (**⚙ Settings**, Project) is passed to the program like arguments in DOS (in the PSP at offset 80h).
- **Standard input** (**⚙ Settings**, Project) is a file of the project that the program reads like a redirected file
  (`prog < input.txt`). Without one, standard input is the keyboard.

## Syntax: NASM or FASM

**Syntax** in **⚙ Settings** (Project) chooses the assembler syntax; `.nasm` and `.fasm` files always use theirs. When you switch to FASM, PocketASM offers to convert
the current program. The built-in examples and snippets are shown in the selected syntax. See [Assembler](assembler.md).

## Saving your work

Your work is a [project](projects.md): kept in the browser, or a folder of your device. Everything is saved
automatically; **Ctrl+S** saves right away. The project's name in the header opens the project menu (all projects, rename, download, close).

PocketASM can be installed as an app (*Add to Home Screen*, or the install button in the address bar). It then works
offline and can open `.asm` files.

## Settings and themes

The **⚙** button in the header opens the settings: the [project's](projects.md#pasmjson) (main file, syntax, command
line, standard input, output file, drives, folder trust) and this device's (theme, editor font, MIDI). *Theme* chooses the colours: **System** follows the light or dark
setting of your device, or pick **Dark**, **Light** or **Blue** (in the style of the blue DOS IDEs). The emulated screen
stays black in every theme, like a monitor. The choice is kept in this browser.
