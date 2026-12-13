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

The Snippets tab inserts pieces of code at the cursor: templates (a COM program skeleton, a QBasic routine), DOS
calls, keyboard, VGA and palette code, the retrace, interrupt vectors and handlers, the timer and the PC speaker, Sound
Blaster, AdLib and MPU-401 routines, math helpers and more. Search by name, tag or code.

- Into an empty editor, a template goes in completely; into existing code, header lines like `org 100h` are left out.
- Built-in snippets are shown and inserted in the selected syntax (NASM or FASM).
- **+ Save** saves the selected text (or the whole program) as your own snippet. Your snippets remember the syntax they
  were saved in; NASM snippets are converted when you insert them in FASM mode.
- **Export JSON** / **Import JSON** move your snippets between devices.
