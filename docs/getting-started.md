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

The emulated screen shows text mode at the start, VGA mode 13h after `mov ax, 13h` / `int 10h`.

- **Desktop:** **▶ Run** (or **Screen**) opens the screen in a window of its own, so you can put it on another display.
  Its toolbar has pause, step, step over, restart, the speed, the keyboard (capture), the size (Fit, 1×, 2×), sound and full screen. Closing
  the window pauses the program. The browser has to allow pop-ups for PocketASM; if it blocks the window, the status
  bar says so.
- **Phone:** **▶ Run** opens a screen of its own, with the debugger below it; the back arrow (or the phone's back
  button) pauses the program and returns to the code.

**⚙ Settings → Screen scaling** (this device):

- **Sharp** (the default): every pixel of the picture gets the same size at any window size; only its edge is blended
  over one screen pixel, so nothing looks uneven or blurry.
- **Whole factors only**: pixel-perfect, with a black border; the picture is as close to 4:3 as whole factors allow.
- **Smooth**: plain smooth scaling.

**⚙ Settings → Screen effect** adds **Scanlines** (the dark gaps between the lines of a CRT; they show when a picture
line is at least about 3 screen pixels high) or **CRT** (scanlines, a slightly curved tube, an aperture grille and a little
glow).

Text that a
program writes with DOS functions also appears in the console box under the screen, which keeps more lines than the
screen and can be copied.

To type into a running program, click (or tap) the screen first, then type. A click on the screen while the program
runs **captures the keyboard** (a frame shows around the screen; with a DOS mouse driver in use, the mouse pointer too): every key goes to the program, Ctrl, Alt, Esc, Tab
and F1–F12 included, so Alt+F or Esc work in DOS programs and F7/F8/F9 don't step. **Ctrl+Alt** releases it, and so do
a click outside the screen, switching to another window and pausing. A mouse click that captures does only that: the program gets the clicks after it, so it doesn't skip an intro. In **full screen**, Chrome and Edge let Esc
through too (hold Esc to leave full screen); other browsers keep Esc for leaving full screen. Without capture, Ctrl and
Alt combinations stay the app's (Ctrl+Enter, Ctrl+S, the debugger keys). On tablets with the desktop layout (an iPad held sideways), the
screen is a tab next to your files instead of a window; closing it pauses the program. On phones and tablets, the on-screen keys under the
screen give you the arrows, Space, Enter, Esc, Y and N, and Shift, Ctrl, Alt and right Shift (held while you touch
them, for games that use them as buttons). **F1…** shows F1–F12 and Tab instead, **Back** returns. The on-screen keys hide when you press a
key on a connected keyboard; the button beside the speed brings them back (on tablets it's always there, to show or hide them).

**Full screen on phones and tablets:** the full screen button (at the right of the tabs, or at the top of a phone's screen) shows the picture as large as
it fits, with the on-screen keys at its left and right, or below it when you hold the device upright. The cross at the top left goes back. A
connected keyboard hides the keys here too, and the keyboard button brings them back. Where the browser has no full screen (iPhones), the picture fills the page instead.

**Typing on a phone:** the keyboard button at the top of the screen opens your device's keyboard, and what you type goes to
the program. The on-screen keys hide until you close it, with the same button or your device's own way. For a combination such as Ctrl+C,
tap **Ctrl** (it stays down until the next key; a second tap releases it), then open the keyboard and type C.

**Typing on a tablet held sideways:** the **Keyboard** key at the start of the on-screen keys opens your device's keyboard. The picture moves above it,
and the on-screen keys hide until you close it with your device's own way.

**Editing on phones and tablets:** while your device's keyboard is open, the editor uses the height above it, so the line you type in stays in view.
A phone held sideways hides the header and the tabs meanwhile.

**The mouse:** programs that use the mouse driver (INT 33h) get the pointer's position over the screen and its
buttons; their mouse cursor replaces the pointer there. The pointer is also hidden while the mouse is captured. On phones, the screen works like a laptop's touchpad: move a
finger anywhere on it to move the cursor (faster moves go further), tap to click, tap with two fingers for a right
click, and tap, then touch again and move, to drag with the button held. **Direct** makes
your finger the cursor instead: tap **Mouse: Touchpad** below the screen (there while a program uses the mouse), or
choose it in **⚙ Settings → Touch mouse** (it holds the left button; a second finger makes it the right button).

A **game controller** (Bluetooth or USB, on phones too) presses keys of the emulated PC: the d-pad and the left stick
are the arrows, A is Space, B is Ctrl, X is Alt, Y is Shift, R is right Shift, Start is Enter and Select is Esc.
**⚙ Settings → Game controller** changes that for the project (it's saved in `pasm.json`). Press a button on the
controller once so the browser sees it.

## Speed

The speed list (next to the run buttons) sets how many instructions run per emulated video frame:

| Setting | Instructions per frame (70 per second) | Like |
|---------|------|------|
| Slow | 2,000 | a very slow PC |
| Normal | 20,000 | about a 286 |
| Fast | 100,000 | a 386 |
| 486 | 300,000 | a 486 at 33 MHz |
| Turbo | 500,000 | a Pentium |
| Max | as many as this device keeps up with in real time (the list shows it: *Max (21 M/s)*) | as fast as it gets |
| Slow-mo | 20,000, but the whole machine runs 20× slower | watching the code execute |

Many DOS games from about 1990 on expect a 386 or 486. If one shows a black screen for a long time, it's probably still
loading: choose **486**. (The Incredible Machine 2 takes about 45 seconds to start at Normal, and under 4 at 486.)

Programs that wait for the vertical retrace or the timer run at the same pace at every setting; only the work between
the frames gets faster. When a setting asks for more than the device can do (Turbo on a phone, a demo that mixes its
music on the CPU), the program slows down and the sound stutters: **Max** avoids that. It measures how busy the
emulation keeps the device and settles at about 70 % of it, slowing down quickly when it falls behind; while a program
waits for a key it keeps its speed (some programs time their hardware with counted loops and fail on a much faster
CPU, like Second Reality's Sound Blaster detection).

## Files, input and the command line

- The project is drive C:: programs read and write its files with the DOS file functions. Add files in the explorer
  (the **Files** tab). See [Projects](projects.md) and [BIOS and DOS](bios-dos.md#files).
- **Command line** (**⚙ Settings**, Project) is passed to the program like arguments in DOS (in the PSP at offset 80h).
- **Standard input** (**⚙ Settings**, Project) is a file of the project that the program reads like a redirected file
  (`prog < input.txt`). Without one, standard input is the keyboard.

## Syntax: NASM or FASM

**Syntax** in **⚙ Settings** (Project) chooses the assembler syntax; `.nasm` and `.fasm` files always use theirs, and a file with a
`format` line (`format binary`, `format MZ`) is FASM. When you switch to FASM, PocketASM offers to convert
the current program. The built-in examples and snippets are shown in the selected syntax. See [Assembler](assembler.md).

## Saving your work

Your work is a [project](projects.md): kept in the browser, or a folder of your device. Everything is saved
automatically; **Ctrl+S** saves right away. The project's name in the header opens the project menu (all projects, rename, download, close).

PocketASM can be installed as an app (*Add to Home Screen*, or the install button in the address bar). It then works
offline and can open `.asm` files.

## The desktop layout

On a desktop the window is laid out like a code editor:

- the **menu bar** (File, Edit, View, Run, Help) and the run buttons;
- the **activity bar** on the left: **Files**, **Sections**, **Snippets** and **Debug** open in the sidebar (a click on the open one
  closes the sidebar), **Export** opens as a tab next to your files;
- the **status bar** at the bottom: messages, the number of problems (click it to go to the first one), the syntax and
  the cursor position. Errors are also marked in the editor.

On a phone, the tabs at the top (Code, Files, Snippets, Export) switch between these.

### Sections

**Sections** (desktop: in the sidebar; phone: the button beside the file tabs) lists what the open file consists of, and a
click jumps there. The section with the cursor is marked. The list has

- the **routines**: a label that is called, or that starts after the code above has ended, with a comment or an empty line
  between. Local labels (`.loop`) and other labels to jump to aren't listed;
- **data** from 16 lines on;
- the **segments**, for example in a source made from an `.EXE`, with their routines and data below them.

The comment above a label is its description.

**Folding:** the arrow beside a line number folds a section into one line, with the number of its lines and its description; click
the arrow or the number of lines to open it. **Edit → Fold all** gives an overview of the file, **Unfold all** opens everything (phone: both
are below the list of sections). **Ctrl+Shift+[** folds the section around the cursor, **Ctrl+Shift+]** opens it.

- A breakpoint or an error inside a folded section marks its line. When the debugger stops inside, it opens by itself, and so it
  does when you type in its line.
- Copying across a folded section copies its lines too.
- **Ctrl+F** (your browser's search) opens everything first, as it finds only visible text.
- Folds aren't remembered when you open another file.

## Saved states

A saved state is the whole emulated PC at one moment: the program, its registers and memory, the screen, the sound
chips, open files. Loading it continues the program exactly there.

- **Run → Saved states…** (desktop) or the disk button on the run screen (phones) shows four slots per project. **Save
  here** saves the running or paused program (it keeps running); **Load** puts it back, paused: **Continue** (F9) runs it.
- **Where you left off:** leaving a project (or the app, or switching to another app on a phone) saves its running or
  paused program, and so does every 30 seconds of running. The next time you open the project, **Run** continues there;
  **Restart** starts the program over. A program that ended starts fresh.
- A state belongs to the program that made it: once the program is changed (assembled differently), its states can't be
  continued any more. Files the program wrote are part of the state; other files of the project are used as they are.
- States are kept in this browser (not in the project's files) and only fit the version of PocketASM that saved them.

## Settings and themes

The **⚙** button in the header opens the settings: the [project's](projects.md#pasmjson) (main file, syntax, command
line, standard input, output file, drives, folder trust) and this device's (theme, editor font, MIDI). *Theme* chooses the colours: **System** follows the light or dark
setting of your device, or pick **Dark**, **Light** or **Blue** (in the style of the blue DOS IDEs). The emulated screen
stays black in every theme, like a monitor. The choice is kept in this browser.

**Help → About PocketASM** (also the last line of the settings) shows the version. **Copy** puts it on the clipboard
together with the browser's name and version, for a bug report. **Check for updates** there looks for a new version; if
there is one, **Reload to update** switches to it. (A new version is also taken when the app starts, but an app that is
only woken, for example from an iPad's Home Screen, doesn't start anew.)
