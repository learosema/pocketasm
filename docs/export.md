# Export

**Export** (desktop: the activity bar or File → Export…, it opens as a tab next to your files; phone: the Export tab)
turns the assembled program into other formats. **Copy** puts the text on the clipboard,
**Download text** saves it, **Download .COM / .BIN / .EXE** saves the machine code (a `.COM` file for `org 100h`, an
`.EXE` for [the MZ format](assembler.md#exe-files-mz), otherwise a raw `.BIN`). **Build … into the project** writes it next to the source instead ([Build](projects.md#build)).

| Format | What you get |
|--------|--------------|
| Listing | address, bytes and source of every line |
| Hex dump | 16 bytes per line with addresses and ASCII |
| QBasic DATA (hex / decimal) + loader | `DATA` lines and a QBasic program that POKEs them into an array and runs them with `CALL ABSOLUTE` |
| QBasic base85 string + loader | the code as a compact string (4 bytes → 5 characters) and a decoder |
| C array | `unsigned char program[] = { ... };` |
| FASM db lines | `db` lines that rebuild the binary |

## QBasic routines

For `CALL ABSOLUTE`, assemble with `org 0`, write position-independent code (no absolute addresses of your own labels)
and end with `retf` (or `retf 2*N` when QBasic passes N arguments). The snippet *QBasic CALL ABSOLUTE routine* is a
template. The loader does `DEF SEG = VARSEG(mc(0))`, POKEs the bytes and calls them.

The base85 decoder uses `DOUBLE` arithmetic, because 85⁵ doesn't fit into a QBasic `LONG`. Its alphabet is
`CHR$(35)` … `CHR$(119)`.
