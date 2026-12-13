# Projects

A project is a folder: your source files, include files, data files for your programs, and an optional `pasm.json`
with the project's settings. The project is also drive **C:** of the emulated PC.

## Starting

PocketASM opens the project you used last. The **PocketASM** logo in the header takes you to the list of projects
(and closes the open one):

- **+ New project** creates a project in this browser with a `main.asm` to start from.
- **Open folder…** opens a folder of your device as a project (Chromium-based browsers: Chrome, Edge, the installed
  app). Changes are written back to the folder, so you can keep the project in git or edit it with other tools.
  Folders starting with `.` (like `.git`) and `node_modules` are left out.
- **Import…** creates a project from a `.zip` file or from single files.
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
your programs; the others are dimmed in the explorer. When a program creates or changes a file, it appears in the
explorer (and in the folder).

## The main file

**Run** assembles the project's main file, marked **▶** in the explorer and in its tab: the file named in
`pasm.json` (`"main"`), otherwise the open `.asm` file, otherwise the first `.asm` file. **Set as main** writes it to
`pasm.json`.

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

All settings are optional. PocketASM writes the file when you change a setting, and reads it when you edit it.

```json
{
  "main": "game.asm",
  "syntax": "nasm",
  "run": { "args": "/v LEVEL1.DAT" },
  "drives": { "D": "assets" }
}
```

| Setting | Meaning |
|---------|---------|
| `main` | the file **Run** assembles |
| `syntax` | `"nasm"` or `"fasm"` for the project's files (`.nasm` and `.fasm` files always use that syntax) |
| `run.args` | the command line for the program (the **Command line** box in the Run tab) |
| `drives` | extra drive letters (`D`–`Z`) for folders of the project: `{ "D": "assets" }` makes `assets` drive D: |

Settings of this device (theme, sound, MIDI devices, speed) are not part of a project; see **⚙**.
