# Snippets and examples

## Examples

**Start from an example** in the list of projects (the PocketASM logo) creates a project with one of these programs:

| Example | Shows |
|---------|-------|
| Hello, DOS | printing with INT 21h, ending a program |
| Palette bars (mode 13h) | mode 13h, setting the DAC palette |
| XOR texture with palette cycling | drawing in mode 13h, palette animation, the retrace |
| Mode X: smooth scrolling | unchained VGA (320 × 240), the map mask, hardware scrolling with the CRTC start address |
| Keyboard sprite (arrow keys) | keyboard input through port 60h, drawing and erasing |
| PC speaker melody | PIT counter 2, port 61h, INT 15h/86h |
| AdLib FM melody (OPL2) | programming the OPL2 at 388h |
| Sound Blaster DMA playback | DSP reset, DMA channel 1, auto-init, IRQ 7 handler |
| MIDI melody (MPU-401) | the MPU-401 in UART mode, General MIDI with drums |
| MIDI in monitor + AdLib synth | reading MIDI input from 330h, playing it on the OPL2 |
| DOS files: write, read, list | creating, reading and finding files |
| Standard input: upper case | a filter reading standard input until the end of file |
| QBasic routine: fill screen | a `CALL ABSOLUTE` routine (`org 0`, `retf`) |

## Snippets

The Snippets view lists small pieces of code to look up and copy: templates (a COM program skeleton, a QBasic routine),
DOS calls, keyboard, VGA and palette code, the retrace, interrupt vectors and handlers, the timer and the PC speaker,
Sound Blaster, AdLib and MPU-401 routines, math helpers and more. Search by name, tag, description or code.

A click opens the snippet's page (desktop: a tab next to your files; phone: in place of the list, the arrow goes back).
It says what the code does, what it expects, what it gives and which registers it changes. Your file stays as it is.

- **Copy** puts the code on the clipboard, exactly as the page shows it. Templates come with their `org 100h`: leave it
  out if your program has one already.
- Built-in snippets are shown in the selected syntax (NASM or FASM).
- **+ Save** saves the selected text (or the whole program) as your own snippet and opens its page, where you can
  describe it or delete it. Your snippets remember the syntax they were saved in; NASM snippets are converted in FASM mode.
- **Export JSON** / **Import JSON** move your snippets between devices.
