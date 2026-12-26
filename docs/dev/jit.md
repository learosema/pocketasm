# The JIT (developer notes)

PocketASM compiles hot x86 code to WebAssembly at run time. These notes are for working on it; they are not a help page.
The work goes in phases (round 8): **J1** the frame (this), **J2** the integer real-mode instruction set, **J3** the
rest of the machine (VGA planes, interrupts) and the switch in Settings, **J4** tuning.

## Why (the spike, round 7)

The interpreter runs 31–45 million instructions per second (Lea's laptop, Node). A quarter of that time goes to the
loop around each instruction before its first byte is read. What real programs run:

- **Basic blocks are short** (3–5 instructions), so compiling single blocks would keep most of the dispatch cost: the
  JIT compiles **regions** (all code reachable through direct branches from a hot entry, loops included).
- **Execution is concentrated:** 90% of the instructions run in the top 1–13 blocks.
- **Data sits next to code** in `.COM`-style programs: millions of writes into the 256 bytes around code. Detecting
  self-modifying code per page would throw code away all the time; it has to be **byte-precise**.
- **Games and demos often wait** (retrace and timer loops): the JIT helps CPU-bound programs, and saves battery
  everywhere (the same work in less time).

The proof of concept (branch `spike/jit`, `tools/jit-spike/`) ran CPU-bound loops 6–22× faster with exactly the
interpreter's results.

## How it works (J1)

**Where:** only in `Machine::run()`'s fast path (`Machine::jitLoop`, `core/src/machine.cpp`) and only in plain real mode
(`cpu.realFast`, 16-bit code segment), so breakpoints, stepping, step over, the trap flag, protected mode and paging
always run the interpreter. Off by default (`machine.jitEnabled`).

**Finding hot code:** after each interpreted instruction that moved IP backward or more than 15 bytes forward (a taken
branch, a call, a return), the loop looks up cs:ip in a direct-mapped table (`jitE`, 16,384 entries). An entry reached
50 times is compiled: the core calls the import `host_jit(cs, ip)`, the worker's generator (`js/core/jit/`) builds a wasm
module, instantiates it and puts its function into the core's function table (the core is linked with
`-sALLOW_TABLE_GROWTH`); the core stores the table index and from then on calls it with `call_indirect`.

**Compiled code** (`codegen.js`): `run(budget)` loads the registers into locals, runs the region's basic blocks (a
`br_table` loop), and returns how many instructions it ran. Before each block it checks the budget (instructions up to
the next timer or sound event, or the end of the slice): events stay exact to the instruction, so the machine ends in
the same state as with the interpreter. Flags are lazy (the last operation's kind, result and operands). Memory is the
core's memory, imported: byte addresses wrap at 1 MB, words at offset FFFFh wrap inside the segment.

**Self-modifying code:** `jitCode` is a bit per byte of the first MB, set for every byte compiled code was made from.

- The interpreter's write paths (`wb`, `ww`, the `rep movs`/`rep stos` fast path) test it; a hit calls `cpu.smc()`.
- Compiled code tests it after each store; a hit ends the region right after that instruction (`jitSmcAddr`).
- Host writes report their range (`Machine::jitWritten`): program loading and EXEC, INT 21h reads (dosfs.js tracks the
  addresses it writes), XMS moves, EMS mapping, VESA bank switches, the debugger's memory edits.
- Leaving plain real mode flushes everything (protected-mode writes aren't checked); so do reset and loading a saved
  state (compiled code is never part of a state).

A hit calls `host_jit_smc(lin, len)`: `jit.js` drops the regions with code in that range (their table slots are reused)
and clears their bits. The cost for the interpreter: one load and test per write; measured against main: no difference
(±1%, within the noise).

**J1's instruction set** is the spike's: `mov`, `add`/`sub`/`and`/`or`/`xor`/`cmp`/`test`, `inc`/`dec`, `push`/`pop`,
`shl`/`shr`, `mul`/`imul`, `lea`, `lods`/`stos`, `jcc`, `jmp`, `call`/`ret`, `loop`, `jmp [mem]`, 16-bit only. Anything
else ends the region; the interpreter runs it.

## Testing

`test/jit.test.mjs` runs every program twice, JIT off and on, for the same number of instructions, and compares
registers, flags, IP, segments, the instruction count and the first megabyte: CPU-bound programs, code that patches
compiled code (itself, `rep movsb`, a DOS file read), wrapping words, timer interrupts in compiled loops, breakpoints,
saved states, and the ~13,500 16-bit instruction lines of the assembler tests run in hot loops. A deliberate bug in the
flags, the word wrap or the write check makes it fail (checked).

Real programs, locally (no third-party software in the repo): a Node script that mounts a folder as C:, loads the
program (`path: 'C:\\NAME.EXE'`, as the app does) and runs two machines side by side; Second Reality with Sound Blaster
music stays identical to the interpreter over 200 million instructions.

## Speed (J1)

50 million instructions each (the spike's benchmark programs), Node, `ipf = 1e9`, Lea's laptop:

| Program | Interpreter | JIT | |
|---|---|---|---|
| mandel (imul, shifts, branches) | 30 MIPS | 152 MIPS | 5.1× |
| sort (call/ret, push/pop) | 37 MIPS | 177 MIPS | 4.8× |
| interp (lodsb, jmp [table + bx]) | 24 MIPS | 107 MIPS | 4.4× |
| sieve (with a rep stosw) | 33 MIPS | 148 MIPS | 4.5× |
| blit (rep movsw) | 131 MIPS | 135 MIPS | 1.0× |

The spike reached up to 22×: the core runs `events()` at least every 256 instructions, so compiled loops return to
the core that often (J4). Second Reality runs only ~4% compiled in J1: it needs `in`/`out`, `rep`, far calls and segment
loads (J2).

## Next

- **J2:** all integer real-mode instructions with 16- and 32-bit operands and addresses (prefixes, `adc`/`sbb`, all
  shifts and rotates, `mul`/`div` with the divide-error check first, `rep` string instructions as loops within the
  budget, `in`/`out` through the core, far `call`/`jmp`/`ret`, segment loads, `pushf`/`popf`, `cli`/`sti`). Rare ones
  (FPU, MMX/SSE, `int n`, `iret`, `hlt`) end the region.
- **J3:** VGA planar memory (compiled code calls the core), interrupts (`irqWindow` after `sti`/`popf`/`out`), the
  Settings switch (on by default; wireframe first), Second Reality with Sound Blaster at Max against main.
- **J4:** the 256-instruction event slice, regions that call each other directly, flag liveness across blocks, compiling
  in the background (a compile takes ~1–3 ms), code that patches itself in a loop (compile such bytes as data reads
  instead of recompiling).
