# Projects

A project is a folder: your source files, include files, data files for your programs, and an optional `pasm.json`
with the project's settings. The project is also drive **C:** of the emulated PC.

## Starting

PocketASM opens the project you used last. The **File** menu (desktop) or the project's name in the header (phone) has
**All projects…**, **Rename…**, **Download .zip** and **Close project** (after closing, the next start shows the list
instead of reopening it). The
**PocketASM** logo also shows the list; the open project stays open, click it (or the logo) to go back. In the list:

- **+ New project** creates a project in this browser with a `main.asm` to start from.
- **Open folder…** opens a folder of your device as a project (Chromium-based browsers: Chrome, Edge, the installed
  app). Changes are written back to the folder, and what other programs change there shows up here, so you can keep the
  project in git or edit it with other tools ([more](#changes-from-other-programs)).
  Folders starting with `.` (like `.git`) and `node_modules` are left out.
- **Import…** creates a project from a `.zip` file or from single files; a `.COM`, `.EXE` or `.IMG`
  becomes its main file.
  If one folder holds everything in the `.zip`, that folder is the project. Files that macOS adds (`__MACOSX`,
  `.DS_Store`) are left out.
  On a phone, a downloaded `.zip` (for example a demo from scene.org) opens this way, or with *Share* → PocketASM from
  the downloads when the app is installed.
- **Open URL…** (also in the **File** menu) creates a project from an address:
  - a GitHub repository or folder (`https://github.com/owner/repo`, `…/tree/main/folder`): all its files (files and
    folders starting with `.` are left out, and files over 4 MB);
  - a GitHub file, or any `.zip`, `.com` or `.exe` on a site that lets other pages download it.

  Many sites don't (scene.org, for example, and GitHub's own *Download ZIP*): browsers only allow it when the site
  says so. Then download the file and use **Import** (or drop it on the window). Without signing in, GitHub allows 60
  repository listings per hour.

When a new project has a program in it (`.EXE`, else `.COM`, else `.IMG`), that's its [main file](#the-main-file):
**Run** starts it. If a `RUNME.BAT` or `START.BAT` comes with an `.EXE` or `.COM` (not in a deeper folder), that
[batch file](#batch-files) is the main file. More ways in:

- **Drag and drop** files or a `.zip` onto the window: on the list they become a new project, on an open project
  they're added to it.
- **Open with**: the installed app (Chrome, Edge) shows up in your system's *Open with* menu for `.zip`, `.com`,
  `.exe` and `.img` files (it doesn't become the default). Such a file opens as a new project; an `.asm` file is added
  to the open project.
- **Share** (Android, installed app): share a file to PocketASM from another app.
- **Start from an example** creates a project with one of the examples.
- **⋯** next to a project: rename it, download it as `.zip`, delete it (projects in the browser) or remove it from
  the list (folders; the folder stays on your device).

After a restart, a folder needs your permission again: click it in the list.

Projects in the browser are kept in this browser's storage. Download them as `.zip` to back them up or to move them
to another device.

## Files

The explorer (the **Files** tab on phones, the sidebar next to the editor on wider screens) lists the files of the project:

- Click a text file to open it in the editor. Open files show as tabs above the editor; **×** closes one.
- **+ File** and **+ Folder** create them in the selected folder, **⇪** copies files from your device into the project.
- Select a file for **Rename**, **Download**, **Delete** and **Set as main**. Binary files show a hex dump.
- Everything is saved automatically: in the browser, or in the folder. **Ctrl+S** saves right away.

Files and folders with DOS 8.3 names (up to 8 characters, a dot and up to 3 more, like `LEVEL1.DAT`) are visible to
your programs; the others are dimmed in the explorer. A program can't remove a folder that has dimmed files in it: DOS
says that it isn't empty. If the main file is a program that DOS can't see, because of its name or its
folder's, it still runs, and the status line says so: it often can't find its files then. When a program creates or changes a file, it appears in the
explorer (and in the folder).

## The main file

**Run** assembles the project's main file, marked **▶** in the explorer and in its tab: the file named in
`pasm.json` (`"main"`), otherwise the open `.asm` file, otherwise the first `.asm` file. **Set as main** writes it to
`pasm.json`. The main file can also be a program: a `.COM`, an `.EXE` or a boot sector (`.IMG`) runs as it is, without
assembling (see [Programs without source](debugger.md#programs-without-source)).

## Build

**Build** (next to Run, **Ctrl+Shift+B**; on a phone in the Export tab) assembles the source file you have open and writes
the program next to it, without running it: `mode13.asm` becomes `MODE13.COM`. It doesn't have to be the main file. If
the open file is included by the main file, or isn't source, the main file is built.

- `org 100h` makes a `.COM`, [the MZ format](assembler.md#exe-files-mz) an `.EXE`, `org 7C00h` (a boot sector) an `.IMG`,
  anything else a `.BIN`.
- The name is the source's, as a DOS name of up to 8 characters. The main file's program gets the name in `output`
  ([pasm.json](#pasmjson)) if there is one.
- If a file of that name is there and Build didn't write it, it asks before replacing it.

## Batch files

A `.bat` file can be the main file: **Run** then works through its lines as DOS does, each program until it ends. The
status line shows the line that runs: *Running… · START.BAT, line 3*. No batch file runs by itself, `AUTOEXEC.BAT`
included; the programs in `autoexec` ([pasm.json](#pasmjson)) run before it.

- **Programs:** `.COM`, `.EXE` and other `.BAT` files (without `call`, the first one doesn't go on), from the current
  folder or the folders in `path`, with their command lines. `lh` and `loadhigh` start a program normally.
- **Source files:** a line can name one, such as `drivers\tsr.asm /x`. It's assembled before the batch file starts, and its
  code works in the debugger: breakpoints, steps, the current line. Its name must be in the file as it is, not in a variable.
- **Output:** `echo`, `echo off`, `@`, `rem`, `cls`, `type`, `prompt`.
- **Variables:** `set`, `path`, `%NAME%`, `%0` to `%9`, `shift`. Programs get them in their environment (up to 380 bytes).
- **Flow:** `if` with `errorlevel`, `exist`, `==` and `not`; `goto`, `for`, `call`, `exit`.
- **Keys:** `pause`, and `choice` with `/c`, `/n`, `/s` and `/t`; `if errorlevel` tells which key it was.
- **Files:** `copy` (with `*`, `?` and `a+b`), `del`, `ren`, `md`, `rd`, `cd`, and drive letters such as `d:`. `del *.*` asks first.
- **Redirection:** `>` and `>>` send the output of a command or program to a file or to `nul`; `<` lets it read a file (up to
  64 KB) instead of the keyboard. What a program writes through the BIOS or straight to video memory stays on the screen.

Pipes (`|`), `copy con` and breakpoints on the lines of a batch file aren't supported.

## Include files

A program can be split into several files:

```nasm
%include "lib/print.inc"     ; NASM
include 'lib/print.inc'      ; FASM
```

The name is looked up relative to the file that includes it, then from the project's root folder; `/` and `\` both
work, and the case doesn't matter. Errors in an include file show its name and line; click them to open the file. The
debugger opens an include file when it stops in it, and breakpoints work in every file.

## pasm.json

All settings are optional. PocketASM writes the file when you change a setting (in **⚙ Settings**), and reads it
when you edit it.

```json
{
  "main": "game.asm",
  "syntax": "nasm",
  "run": { "args": "/v LEVEL1.DAT", "stdin": "INPUT.TXT", "cwd": "games", "segment": "1000h" },
  "output": "GAME.COM",
  "autoexec": ["drivers/SOUND.COM /A220"],
  "memory": { "xms": 11200, "ems": 4096 },
  "drives": { "D": "assets" },
  "files": { "big.asm": { "format": "mz" } },
  "gamepad": { "a": "KeyZ", "b": "none" }
}
```

| Setting | Meaning |
|---------|---------|
| `main` | the file **Run** assembles (or runs, for a `.COM`, `.EXE`, `.IMG` or a [batch file](#batch-files)) |
| `syntax` | `"nasm"` or `"fasm"` for the project's files (`.nasm` and `.fasm` files always use theirs; a file with a `format` line is FASM) |
| `run.args` | the command line for the program |
| `mouse` | `false`: no mouse driver, as on a PC without a mouse. Some games, such as Maniac Mansion, ignore the cursor keys while there is one. From the program's next start; a driver that a program installs itself still works |
| `run.stdin` | a file the program reads as standard input (`prog < file`); without it, the keyboard |
| `run.cwd` | the folder the program starts in (its current directory); without it, the program's own folder |
| `run.segment` | where the program is loaded, as `"1000h"` or `"0x1000"`; only for programs that need a certain place. A `.COM` or `.EXE`: the segment of its PSP, 00A0h to 9000h (without it 01A2h; `autoexec` programs come first and push it up). A boot sector or raw code: its segment (without it 0 for `org 7C00h`, else 1000h), so `"07C0h"` with `org 0` starts a boot sector at `07C0:0000` |
| `autoexec` | programs (`.COM`/`.EXE` of the project, or source files such as `drivers/tsr.asm`, each with its command line) that run before yours, like an `AUTOEXEC.BAT`: TSRs such as sound or mouse drivers stay in memory ([TSRs](bios-dos.md#memory-and-programs)). Each must end or stay resident by itself. A source file is assembled first; while it stays resident, its code works in the debugger like yours: breakpoints in its file, the current line, step over (its installation, before your program starts, runs without stopping) |
| `memory` | memory above 1 MB in KB: `xms` (default 11200) and `ems` (default 4096), together at most 15296; 0 = no XMS or EMS driver ([XMS and EMS](bios-dos.md#xms-and-ems)) |
| `output` | a file name: **Run** also writes the assembled program into the project (e.g. `GAME.COM`, to run it from DOS later or keep it in git) |
| `files` | settings per file: `"format": "mz"` makes a NASM file an `.exe` ([EXE files](assembler.md#exe-files-mz)); FASM says `format MZ` in the source |
| `gamepad` | keys for a game controller's buttons (`up` `down` `left` `right` `a` `b` `x` `y` `l` `r` `select` `start`), as key codes like `"Space"`, `"KeyZ"`, `"ControlLeft"`, `"ArrowUp"`, or `"none"`; only the changes from the [default](getting-started.md) |
| `drives` | extra drive letters (`D`–`Z`) for folders of the project: `{ "D": "assets" }` makes `assets` drive D: (a folder of your device: see [Disks](#disks)) |

**⚙ Settings** shows the same settings under *Project* (`autoexec` as *Before the program*: the files in order, each
with its command line; `mouse` as *Mouse driver*; `run.cwd` as *Start folder*; `run.segment` as *Load segment*; `memory` as *Memory above 1 MB*). Settings of this device (theme, editor font, sound, MIDI
devices, speed) are not part of a project.

When a program ends with an error code and it looked for a file that isn't there, the status line names the file and the
folder the program ran in. A wrong *Start folder* is a common reason.

## Opening a file from your system

The installed app can be the program that opens `.asm`, `.inc` and `.s` files. The browser gives PocketASM only the file,
not its folder, so a dialog offers **Open its folder**: confirm the folder in the picker, and it opens with the file
selected. Changes are saved there, and **Build** writes the program next to the source. A folder that you've opened
before opens right away (or after one click, when the browser asks for the permission again). **Only copy it** puts a
copy into your last project instead.

## Disks

A big folder of your device, such as `C:\dos` with your games and compilers, doesn't have to be a project. Your project can
use it as a **disk**: **+ Add a disk…** in the explorer, or **⚙ Settings** → *Drives* → **Add drive** → **A folder of
this device…** (Chrome and Edge). It becomes
drive `D:`, or the next free letter; the project stays `C:`.

- The explorer shows it below the project, and **+ Add a disk…** adds another one. Folders are read when you open them. Click
  a program (`.COM`, `.EXE`, `.IMG`) to see its disassembly, **Run** starts it (or a `.BAT`), in its own folder. It doesn't
  become the main file: **Restart** starts it again, **Run** at the top starts your main file. Text files open in the editor,
  others show a preview. **⋯** next to the drive opens its settings.
- **Build** (Ctrl+Shift+B) with a source file of the disk open writes its `.COM` or `.EXE` next to it, in the folder;
  `%include` and `incbin` files are found there. **Run** at the top still starts your project's main file.
- **Editing files there** works as in an opened folder: what you type is saved straight to the folder on your device. New
  files and folders, and files you add, go into the folder that is selected (click the drive's heading for its top folder).
  You can rename files (not folders: browsers can't do that) and delete both. A deleted file is gone from your device.
  The browser asks for the permission to write the first time. If you say no, your text stays in the editor, and Ctrl+S
  asks again.
- Text files that aren't UTF-8, such as old DOS texts with umlauts or box characters, are only shown: saving them would
  destroy these characters.
- **Changes from other programs** show up when you come back to PocketASM, in the folders you opened. If a file changed both
  here and in the folder, the same bar as for [projects](#changes-from-other-programs) asks which version you want.
- It can be any size: a folder is read when a program looks into it, a file when a program needs it. If that takes a moment,
  the status line says so.
- Programs work on a copy, as in an [opened folder](#folders-and-trust). If you edit a file that a program changed, your
  version goes to the folder. When they changed something, the same bar shows up:
  **Apply to folder** writes it to the folder, **Discard** forgets it, **Trust this disk** lets programs write to the
  folder from now on (the settings have that, too). If a file was changed by something else meanwhile, it asks before
  replacing it. The browser asks for the permission to write the first time.
- A program can't rename a folder that is already on the disk (*access denied*): browsers can't do that. Files, and folders
  that the program made itself, work.
- Files need DOS 8.3 names, as in the project.
- Some files the browser doesn't let a page read or write, such as `.cfg` files (games keep their settings there): see
  [Files the browser refuses](#files-the-browser-refuses).
- The disk belongs to this project in this browser. It isn't in `pasm.json`, so it's not there on another device.
- After a restart, the browser wants your permission again: a bar asks for it. Until then the project runs without the disk.
- If `pasm.json` uses the same letter, the disk moves to the next free one.
- [Batch files](#batch-files) can use disks: start programs there (`d:\tools\make`, or with `path d:\tools`), copy files, or go
  there with `d:`. The programs in `autoexec` have to be files of the project, but they can use files on a disk.
- The browser doesn't open some folders, such as those of the system. Then pick a folder inside or somewhere else.

## Files the browser refuses

Chrome and Edge don't let a web page read or write files of some types, because they can be dangerous: `.cfg`, which many
DOS games use for their settings, is one. When a program (or you) writes such a file to a disk or an opened folder,
PocketASM puts it into `pocketasm-blocked.zip` in the top folder, under its path, and says so. Programs and the explorer
see it in its folder as any other file, also the next time.

- DOS programs outside PocketASM don't see these files until you unpack the .zip over the folder.
- When a program ends soon after it didn't find a `.cfg` file (games often print "run setup first"), the status line
  says that the browser may hide it.
- A file of such a type that's already in the folder stays invisible to PocketASM: the browser doesn't even list it. To
  use it, add it in the explorer (upload it into its folder): it goes into the .zip. The one in the .zip is the one
  programs see, also if you change the other one later.

## Changes from other programs

An opened folder can change while the project is open: you save a file in another editor, switch the git branch, or copy
a program into it. PocketASM looks at the folder when you come back to it (Chrome and Edge 133 and later also report
changes right away): new, changed and deleted files show up, the open file shows its new text, and a running DOS program
sees the new files.

If a file changed **here and in the folder**, nothing is overwritten. A bar asks which version you want: **Keep mine**
writes yours to the folder, **Take the one from the folder** drops yours. If you close the project before you answer, it
asks again. A file that a program changed in its copy (see below) keeps the program's version; if the folder has a newer
one, **Apply to folder** asks, and **Discard** gives you the newer one.

A file with Windows line ends keeps them when you edit it. Deleting a folder leaves files in it that aren't part of the
project (hidden ones, or `node_modules`), and the folder with them.

The project is read into memory when you open it, up to 4096 files or 64 MB together. It's meant for the folder of a
program, not for a whole hard disk. If a folder has more, PocketASM offers to add it to the open project as a [disk](#disks), or to
make a new project with that disk.

## Folders and trust

When you open a folder of your device, programs first work on a **copy** of it: what they write, rename or delete stays
in memory, and the folder doesn't change. A bar shows how many files they changed (the explorer marks them with •):

- **Apply to folder** writes their changes to the folder.
- **Discard** throws them away; the project is as it is in the folder again.
- **Trust this folder** lets programs write to the folder directly from now on (and applies what's pending). It's the
  same as *Programs may change the files in this folder* in **⚙ Settings**, where you can also take it back.

So a program with a bug can't wipe your files. What you change yourself (in the editor and the explorer) is always
saved to the folder. The copy is gone when you close the project or the app. Projects in the browser don't need this:
programs write to them directly.
