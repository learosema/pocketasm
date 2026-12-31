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
  `rep movs`/`rep stos` report everything from the lowest to the highest hit, `pusha` and far calls all they push: every
  region in that range has to go, not only the last one hit. (With J6's small regions a missed one crashed The Incredible
  Machine 2, which loads parts of its code while it runs.)
- Host writes report their range (`Machine::jitWritten`): program loading and EXEC, INT 21h reads (dosfs.js tracks the
  addresses it writes), XMS moves, EMS mapping, VESA bank switches, the debugger's memory edits.
- Leaving plain real mode flushes everything (protected-mode writes aren't checked); so do reset and loading a saved
  state (compiled code is never part of a state).

A hit calls `host_jit_smc(lin, len)`: `jit.js` drops the regions with code in that range (their table slots are reused)
and clears their bits. The cost for the interpreter: one load and test per write; measured against main: no difference
(±1%, within the noise).

**Entering a region in the middle:** every block of a region is also a (secondary) entry into the same function
(`run(budget, pc)`): compiled code stops before a block that doesn't fit the budget, and goes on from there after the
event. Secondary entries give way to other hot code in the table; a region's own entry stays.

## The instruction set (J2)

All integer real-mode instructions, with 16- and 32-bit operands and addresses (all prefixes; the `x86.js` decoder
mirrors `CPU::exec()`): ALU incl. `adc`/`sbb`, `inc`/`dec`/`not`/`neg`, `mul`/`imul` (all forms)/`div`/`idiv`, all shifts
and rotates (constant `shl`/`shr`/`sar` inline, the rest through a helper that is `CPU::shift()` in wasm), `shld`/`shrd`,
`bt*`, `bsf`/`bsr`, `setcc`, `cmovcc`, `bswap`, `xadd`, `cmpxchg`, `movzx`/`movsx`, `xchg`, `lea`, `cbw`/`cwd`…, flag
instructions, `lahf`/`sahf`, `pushf`, `cli`, `xlat`, `salc`, push/pop of everything incl. `pusha`/`popa` and segment
registers, `mov` to and from segment registers, `lds`/`les`/`lfs`/`lgs`/`lss`, `enter` (level 0)/`leave`, all string
instructions with and without `rep`, `in`/`out`, near and far `jmp`/`call`/`ret` (direct and indirect), `jcc` (short and
near), `loop`/`loopz`/`loopnz`/`jcxz`.

- **Divide errors:** the region ends before the `div` (the interpreter raises #DE). Division is done in i64, so wasm
  never traps.
- **`rep`** string instructions are loops; they end their block and take their iterations from the budget (the
  interpreter counts each iteration as an instruction).
- **`in`/`out`** call the core (`pa_jit_in`/`pa_jit_out`) with the instruction count so far, so the retrace bit and the
  timer read exactly as in the interpreter. Afterwards the region ends if the run loop is needed (`jitStop`: interrupts
  may be deliverable, the VGA went planar, plain real mode ended).
- **A far transfer** (CS changes) ends the region.
- **Flags and dynamic exits:** an instruction that can end the region (a store, `in`/`out`, `div`) counts as reading
  all flags, so the liveness pass never drops flag work that would be visible there.
- **Not compiled** (the region ends there): FPU (the common part since #218, see below), MMX/SSE, `int`/`iret`/`hlt`, `popf`/`sti`, `ins`/`outs`, BCD
  adjustments, `enter` with nesting, system instructions, `rdtsc`, `cpuid`, `cmpxchg8b`, invalid encodings.

## The machine (J3)

- **Planar VGA** (16-colour modes, mode X): accesses that touch the VGA's window go to the core (`pa_jit_vga_read`/
  `pa_jit_vga_write`) byte by byte, low byte first, like the interpreter's `rb`/`wb` (the latches see the same order).
  The window comes from the core at the entry (module globals); an `out` that changes it ends the region.
- **Interrupts:** `sti`, `popf`, `iret` and `int` stay with the interpreter; after an `out` that may make an interrupt
  deliverable (`irqWindow`) the region ends.
- **In the app:** on by default (the worker turns it on); Settings › This device › *Compile hot code (JIT)* turns it
  off per device (`localStorage` `pocketasm.jit`; Lea picked variant A of the round 8 wireframes).

## Tuning (J4)

Measured with a CPU profile of Second Reality (the core built with `--profiling-funcs`) and the benchmarks:

- **Compiling** took ~12% of the demo's time: the wasm writer spread large arrays (`wasm.js` writes into a growing
  byte buffer now, the code builder too): 0.75 → 0.55 ms per region, the module writer gone from the profile.
- **Deferred compiling** (the app): the worker's machine sets `jitDeferred`; `host_jit` queues the entry and the worker
  compiles at most 4 ms per frame (`jitDrain`), not counted as the program's time for Max. A burst of new code (a new
  effect) no longer stalls a frame (Lea saw Max drop to ~5 M/s now and then).
- **`int n`, `iret`, `popf`, `sti`** compile (each ends the region: a new CS, or interrupts may become deliverable;
  `iret`/`popf`/`sti` set `irqWindow`, `sti` the interrupt shadow, like the interpreter).
- **Conditions from a known operation:** a `jcc`/`setcc`/`cmovcc` after a `cmp`, `sub`, `test`, logic op, `add`, `inc`
  or `dec` in the same block tests the operands directly (`cmp a, b; jl` → `a < b` signed), without materializing the
  flags.
- **The event slice:** `events()` runs at least every 2048 instructions (was 256). Nothing waited for it: host input
  resets `nextEvent`, port writes set `irqWindow`; INT 15h/86h's wait is scheduled as an event of its own.

Results (Node): mandel 7.7×, sort 6.9×, sieve 6.0×, interp 3.8×. **Second Reality** (with the PIT fix, PR #77, so it
really draws 70 frames a second): 96% compiled, ~63 MIPS vs ~22 interpreted (~2.9×): an emulated second at the 486
preset takes ~0.33 s instead of ~0.97 s; identical to the interpreter over 1,200 million instructions. The interpreter
itself is as fast as on main (mandel +0.2% over 14 alternating runs).

**Flags** are written out at every exit from a region, and before `clc`, `stc` and the like. Where the code generator
knows the pending operation (add, sub, logic, inc, dec), that's inline code; else the helper `matBody`, which has no
branches but for the kind. Together +12% on the FPU pixel loop.

## Chaining (J5)

Second Reality spends most of its time waiting for the next frame in a loop of tiny pieces (far call, `int 0FCh`,
`sti`, an indirect call, `iret`, `retf`): about 6 instructions per call into compiled code, every call ending at a
dynamic exit. The run loop's dispatch took ~22% of the time, `events()` after `sti`/`iret` ~11%.

- **`irqWindow` 1 or 2:** `sti`, `popf`, `iret` and the end of an interrupt shadow set 1 (IF may have changed): the run
  loop only checks `irqNow()` (IF, no shadow, a PIC request, a mouse event or a queued key) instead of running
  `events()`; devices (PIC/PIT/DMA/SB writes), exceptions and paging set 2 (`events()` runs). Everything else
  `events()` does is scheduled by `nextEvent`. Not with the trap flag: `run()` single-steps then (Second Reality's
  unpacker decrypts itself under TF).
- **Chaining:** at a dynamic exit a region looks up the next entry in the core's table (`jitE`, same hash as
  `jitSlot`) and goes on with `return_call_indirect` (wasm tail calls: no stack growth), passing the count so far
  (third parameter; `b0 = budget + acc`, so in/out see the chain's exact count). Only when: this region ran
  something (one that stops before its first instruction would chain to itself), budget left, no stop from in/out,
  no write into compiled code, no shadow, no TF, not into the BIOS, and `irqWindow` 0, or 1 with no interrupt to
  deliver (`IRQREADY`: the run loop's view of the PIC, mouse and keyboard, recomputed after every port access from
  compiled code, since reading a Sound Blaster port can raise IRQ 5). Engines without tail calls (feature-detected)
  return to the run loop as before.
- **Registers in and out:** the prologue is built after the body and loads only the registers and segment bases the
  body uses; the epilogue stores only those it wrote. With chaining this is what made the difference: chaining alone
  moved the cost of each boundary from C++ into wasm.

Results (Node, i5-7200U): Second Reality 69 → 80 MIPS (+15%), the interpreter-in-asm benchmark +10%, the loop
benchmarks unchanged; 6 → ~30 instructions per call from the run loop. Identical to the interpreter over 1200M
instructions of Second Reality. Also found: the BIOS stubs' `iret` doesn't set `irqWindow`, so a pending IRQ waits
until the program's next `sti`/`iret` (both paths alike).

## Far calls, and smaller regions (J6)

Counted where regions end in real programs. Near `call`/`ret` pairs already stay inside a region (since J2). Most of the
frequent exits were **direct far calls and their `retf`** (up to all of them in a game compiled for the large memory
model); in Second Reality's wait loop `int`, `iret`, `sti` and indirect calls as well.

- **Regions span segments:** blocks are keyed by segment and offset (`key(cs, ip)` in `x86.js`). A region first collects
  the code in its entry's segment, then what direct far calls and jumps lead to and what follows the calls. A far call
  to a known block sets CS and goes on there; `retf` compares CS:IP with the region's far return sites. Not into the
  BIOS segment. If the call's pushes wrote into compiled code, the region ends at the target.
- **Small regions are faster:** at most 50 instructions in the entry's segment and 50 more through far calls (was 400).
  The engine first compiles a wasm function quickly, then again with its optimising compiler in the background, and that
  one's time grows much faster than the function's size. With 400 + 400 instructions one program ran several times
  slower. Chaining connects the pieces.
- `int`, `iret`, `sti` and indirect calls still end a region.
- **Regions with FPU code** get 100 instructions in the entry's segment: a loop that computes every pixel was 10% faster
  (200 gave no more). Integer code stays at 50.

Results (Node, median of three alternating runs, two for the last row; CPU time includes the engine's background compiling):

| ms per million instructions | elapsed, before | after | CPU time, before | after |
|---|---|---|---|---|
| game A (graphics adventure) | 6.9 | 3.2 | 13.2 | 4.8 |
| game B (strategy) | 15.3 | 9.6 | 49.6 | 13.4 |
| game C (puzzle) | 10.0 | 8.4 | 29.7 | 15.7 |
| a BASIC environment | 10.7 | 10.4 | 22.8 | 12.4 |
| Second Reality, start | 12.1 | 11.9 | 13.1 | 12.4 |
| Second Reality, after 1000M instructions | 3.55 | 3.7 | 6.6 | 4.6 |

Identical to the interpreter over 630 to 980 million instructions of each program.

## The FPU (#218)

Compiled: loads and stores of 32- and 64-bit reals and 16-, 32- and 64-bit integers, the constants, `fadd`/`fsub`/`fmul`/
`fdiv` in all forms, all compares, `fxch`, `fchs`, `fabs`, `fsqrt`, `frndint`, `fpatan`, `fcos`, `fcmovcc`, `ffree`,
`fincstp`/`fdecstp`, `fnclex`, `fldcw`, `fnstcw`, `fnstsw`, `fwait`. Everything else ends the region (`fsin`, `fptan` and
the like, 80-bit and BCD operands, `fxam`, `fprem`, `fscale`, `fxtract`, `fninit`, the environment).

- **`fpatan` and `fcos`** call `atan2` and `cos` in the core (`pa_jit_atan2`/`pa_jit_cos`): the functions the
  interpreter uses, so the results are the same bit for bit, which the host's `Math` doesn't promise. An operand of
  `fcos` of 2^63 or more (it sets C2) is a rare case.
- **Rare cases end the region before the instruction**, so the interpreter does them exactly: an empty or full register
  stack, a NaN operand or result (wasm doesn't define a NaN's bits), a zero divisor, an integer store out of range, a
  32-bit store that gives infinity, 8 bytes that wrap or touch a planar VGA window, `CR0.TS`/`EM`, and the first FPU
  instruction after a reset (`fpuUsed`). Compiled code therefore never sets an exception flag. A program that keeps
  calculating with NaNs or infinities it stores as 32 bits runs in the interpreter there.
- **Registers** stay in the core's memory: a write goes there at once, and a block keeps the values it used in locals. TOP
  is a local too; inside a block the code generator knows the offset to it.
- **The tag word** only says empty (3) or not (0), in the interpreter too: programs see the classes from `fullTags()`. In
  compiled code it's rotated so that ST(0) is at bit 0; a block checks each register once and writes its tags at the end.
- **`fip`, `fop`** are constants, written when a block ends; `fdp` is the operand's address.
- What's pending is written by `fpSync`, which every branch out of a block goes through.

| Node, Lea's laptop | before | after |
|---|---|---|
| `himand64` (1280x1024 Mandelbrot, 750M instructions; three runs at once) | 16.8 s, 7% compiled | 4.65 s, 100% |
| `fld`, `fmul`, `fadd`, `fcom`, `fnstsw`, `fstp` in a loop | 29 MIPS | 265 MIPS |
| an integer loop | 312 MIPS | 311 MIPS |

`himand64` stays identical to the interpreter (compared every 9,973 instructions, 60 million of them).

**When testing it:** the exception flags are sticky, so clear them in the loop (`fnclex`), and compare after every slice
(`twin`'s `fpu: true`), not only at the end. After a rare case the interpreter goes on until a jump of more than 15 bytes.

## A range of a loop's iterations (#227)

For splitting a loop over several machines: `machine.setLoop({ cs, head, exit })` and `loopLeft`. `run()` returns
`'loop'` at the head when the range is used up, and at the exit. The interpreter counts when it runs the head's
instruction; compiled code counts down at the start of the head's block, without leaving (`region()` makes the head a
block and ends at the exit). A block that hands its first instruction back to the interpreter gives the count back.
Setting or removing a loop drops all compiled code, so set it once per loop, not once per range. Counting costs about 7%
on a loop of 200 instructions; nothing without a loop. `test/loop_range.test.mjs`: any cut into ranges gives the state
of one run.

## A loop on several machines (#227, `js/core/loops/`)

`LoopPool` (pool.js) runs a loop's iterations in chunks on helper machines in workers (helper.js), from copies of the
memory, and applies the chunks in order, each only if the real machine would have done the same: every byte it read
before writing it had the value that running in order gives (**read tracking**: `machine.tracking`, a bit per byte
written and read-first, in the interpreter and in compiled code), the registers and flags still read later
(liveness.js) and the FPU are what it started from, and it ends before the next timer or sound event. A helper stops
before INT, ports, HLT, x87 saves, system, MMX and SSE instructions, and on an exception; the real machine takes those.
`LoopRunner` (runner.js) is used in place of `machine.run()` and finds the loops itself: the backward branches in the
code the JIT compiles, of which it tries those the program is seen in again and again. It gives a loop up for good when
a check fails, an iteration is too long, too little is left, nothing counts (a wait loop: idle skipping does that for
free) or its visits are short. `tools/loops/real.mjs` runs real programs both ways and compares (the clock stands still,
and each run has its own process: compiled wasm is cached).

`test/loop_pool.test.mjs` and `test/loop_runner.test.mjs` compare with one machine; `tools/loops/bench.mjs` measures.
**In the app** (experimental, DEV and local builds, off by default): *Run hot loops on several cores*. The emulator's
worker starts the helpers as workers of its own (loops/app.js: cores minus two, at most 8, 4 on a phone) and uses the
runner at speed Max only, without breakpoints or a batch file. A slice with it waits in the command queue; a command
gets the machine at the end of the running batch, and instructions beyond the slice are taken off the next ones.
`test/e2e/multicore.test.mjs`. Headless Chrome, 16 logical cores, 8 helpers: a 256-byte intro 14.5 -> 26.5 frames a
second, the raymarcher 2.3 -> 7.

## Testing

`test/jit.test.mjs` runs every program twice, JIT off and on, for the same number of instructions, and compares
registers, flags, IP, segments, the instruction count and the first megabyte: CPU-bound programs, code that patches
compiled code (itself, `rep movsb`, a DOS file read), wrapping words, timer interrupts in compiled loops, breakpoints,
saved states, `in` from the retrace port, far calls between segments, `rep scas`/`cmps` with DF set, 32-bit operands
and addresses, divide errors into the program's own handler, and the assembler tests' instruction lines (~18,500,
16- and 32-bit, incl. stack and segment instructions) in hot loops. A deliberate bug in the flags, the word wrap or the
write check makes it fail (checked in J1).

Real programs, locally (no third-party software in the repo): a Node script that mounts a folder as C:, loads the
program (`path: 'C:\\NAME.EXE'`, as the app does) and runs two machines side by side; Second Reality with Sound Blaster
music stays identical to the interpreter over 400 million instructions (into the demo, `key(code, key)` with the
DOM key value, or Enter has no ASCII code). FASMLITE assembling FASM.ASM gives FASM.EXE byte for byte with the JIT on
(it runs in unreal mode, so nothing is compiled there).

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
the core that often, and before each event the interpreter runs the part of the budget that doesn't fit a whole block
(J4). J2 gives about the same numbers on these benchmarks (blit: `rep movsw` runs compiled now).

**Second Reality** (Sound Blaster music, mode X; Node): identical to the interpreter over 400 million instructions,
~80% compiled; 300 million instructions take 9.4 s instead of 13.7 s, so one emulated second at the 486 preset
(21 million instructions) takes ~0.65 s instead of ~0.96 s. What's left: its main loop polls with `int 16h`, its own
`int 0FCh`, `iret` and far calls, which end each region after ~5 instructions (J4).

## Next

- **Later:** flag liveness across blocks, compiling
  in the background (a compile takes ~1–3 ms), code that patches itself in a loop (compile such bytes as data reads
  instead of recompiling).

## Idle skipping

Programs that wait (for the retrace, the timer, a key) repeat a short loop. `Machine::skipIdle` watches a few rounds in the
interpreter; when a round ends in exactly the state it started with, the rounds that would do the same are skipped. The
result is the same as without it, instruction count included (`test/idle_skip.test.mjs` compares both).

- **The state** is the registers, flags, segments and every byte the round wrote. A round that writes (`int`, `call`) is
  watched twice: both have to leave the same bytes. While watching, `codeMap` is all ones, so the interpreter's writes
  report to `smc()` without a new test in the write paths.
- **What the round read** has to stay the same until the end of the skip: the next timer or sound event, the next retrace
  edge (3DAh), the end of the time slice. Memory only changes in interrupts, so tick counters and flags need nothing extra.
- **3DAh bit 0** changes every 16 instructions, so a loop that reads it repeats after a multiple of 32.
- **Everything not known to be harmless stops the watching** (`CPU::spoil`): port writes, the timer chip, sound ports,
  VGA memory, the FPU, MMX and SSE, system instructions, most BIOS and DOS calls, writes in protected mode. The trap flag
  stops it too: Second Reality's unpacker turns it on in a loop.
- **The cost:** a failed try doubles the distance to the next, up to 65,536 instructions. CPU-bound programs: ±1%.
- Not while debugging (breakpoints, step over) and not with paging. `machine.idleSkip = false` turns it off for tests.
- Skipped time counts as `idled`, like `hlt`, so Max doesn't take it for the device's speed.
