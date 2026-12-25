# JIT spike (round 7)

Question: would compiling x86 code to WebAssembly at run time pay off, and what would it take? First where the time
goes today, then a small proof of concept. Nothing here is wired into the app.

## Where the time goes today

Measured on Lea's laptop (i5-7200U at 3.1 GHz), Node 24, unthrottled (`ipf = 1e9`).

**Speed of the interpreter:** 31–45 million instructions per second (MIPS) on Keen 4, two demos and the benchmark
programs in `bench/` (my own, see below).

**Profile** (V8 `--cpu-prof`, the core linked with `--profiling-funcs`), self time:

| | Keen 4 | demo | synthetic loop |
|---|---|---|---|
| `CPU::exec()`: decoding and executing (most helpers inlined) | 42% | 50% | 55% |
| `Machine::run()` + `CPU::step()`: the loop around each instruction | 24% | 21% | 20% |
| `modrm()`, `alu()`, `push`/`pop`, memory helpers | the rest | | |

A quarter of the time goes to the per-instruction loop before the first opcode byte is even read: two `double`
compares, five flag checks, the BIOS-stub check, `icount++`, `ipStart`, `segOv`, `a32`.

**What runs** (`instrument.patch`: block, opcode and code-write statistics in a scratch build):

- **Basic blocks are short:** 3–5 instructions on average (Keen 4: 4.8, a demo: 3.9; only the Mandelbrot loop: 19).
  Compiling single blocks would keep most of the dispatch cost; a JIT has to compile whole regions with their loops.
- **Execution is concentrated:** 99–100% of the instructions run in blocks entered at least 10,000 times; 90% of them
  in the top 1–13 blocks.
- **Data sits next to code:** in `.COM`-style programs the variables follow the code, so there are millions of writes
  into 256-byte areas that also hold code (Mandelbrot: 5.1 million, the sort: 2.5 million per 100 million
  instructions). Detecting self-modifying code per page (or even per 256 bytes) would throw compiled code away all the
  time. It has to be byte-precise.
- **Games and demos often wait:** at unthrottled speed the demos spend most of their time in 3-instruction loops that
  wait for the vertical retrace or the timer (`in al, dx` / `test al, 8` / `jz`). At the app's normal speeds they are
  throttled anyway. A JIT helps CPU-bound programs at Turbo speed, and saves battery on phones at every speed (the
  same work in less CPU time).

## The proof of concept

`jit.mjs` (~460 lines) and `wasm.mjs` (a tiny wasm binary writer):

- **Scope:** plain 16-bit real mode, ~35 instruction forms (`mov` in all forms, `add`/`sub`/`and`/`or`/`xor`/`cmp`/
  `test`, `inc`/`dec`, `push`/`pop`, `shl`/`shr`, `mul`/`imul`, `lea`, `lods`/`stos`, `jcc`, `jmp`, `call`/`ret`,
  `loop`, `jmp [mem]`). Anything else ends the region and the interpreter takes over.
- **Regions:** all code reachable through direct branches from a hot entry (50 visits), loops included, becomes one
  wasm function: a `br_table` dispatch loop over its basic blocks. Calls and returns stay inside the region when the
  return site is known; a hot exit target (an indirect jump's) is compiled into the region on the next round.
- **Registers** live in wasm locals; the code reads and writes the core's memory directly (it imports the core's
  `WebAssembly.Memory`).
- **Flags:** lazy (the last operation's kind, result and operands), with exactly the interpreter's CF, PF, AF, ZF, SF,
  OF; a liveness pass per block drops flag work that the next instruction overwrites anyway.
- **Correctness check:** `bench.mjs` runs the interpreter and the JIT to the same instruction count and compares all
  registers, flags, IP, the first megabyte of memory and the instruction count.

**Results** (100 million instructions, `node tools/jit-spike/bench.mjs <name>`; every run: same final state):

| Benchmark | What it does | Interpreter | JIT | Faster |
|---|---|---|---|---|
| `mandel` | integer Mandelbrot: `imul`, shifts, branches | 28 MIPS | 613 MIPS | 21.6× |
| `sort` | bubble sort with a compare subroutine: `call`/`ret`, `push`/`pop`, memory | 28 MIPS | 321 MIPS | 11.6× |
| `interp` | a bytecode interpreter: `lodsb`, `jmp [table + bx]` | 30 MIPS | 230 MIPS | 7.7× |
| `sieve` | prime sieve (with a `rep stosw`, which stays interpreted) | 33 MIPS | 191 MIPS | 5.7× |
| `blit` | `rep movsw` to the VGA memory | 118 MIPS | 123 MIPS | 1.0× |

Compiling costs about 3 ms per region (`new WebAssembly.Module`, synchronous); the benchmarks need 2–26 regions.

**Real programs** (`coverage.mjs`, with timer interrupts): with this small instruction set 75% (Keen 4), 79% and 67%
(two demos) of the instructions already ran compiled. What's missing there: `in`/`out`, far calls and returns, segment
register loads, `rep` string instructions, interrupts.

## What a real JIT would need

1. **Dispatch inside wasm:** the core calls compiled code through its function table (`call_indirect`), and compiled
   regions jump to each other directly; no JS loop. (The PoC's JS loop is fine for compiled loops, slow everywhere
   else.)
2. **The whole real-mode instruction set** (32-bit operands and addresses, all prefixes); anything rare still ends the
   region.
3. **Self-modifying code:** a byte-precise map of compiled code, checked in the core's write paths. Those paths are
   hot: the check must not slow down the interpreter (measure, like every core change).
4. **The rest of the machine:** VGA planar memory (call into the core), timers and interrupts (a budget up to the next
   event; the PoC does that), exceptions (compiled code must not fault halfway: checks before, or fall back), the
   debugger (breakpoints and stepping: interpreter only), saved states (only caches, nothing to save).
5. **Protected mode and paging:** later or never; the JIT would only run in plain real mode, like the core's existing
   fast path.
6. **Tests:** the PoC's differential check (same instruction count, same state) over every instruction line of the
   assembler tests and over real programs.

**Estimate:** one to two weeks of focused work for 1–4, then tuning. **Expected gain:** 5–20× on CPU-bound code, little
for programs that mostly wait or copy with `rep`.

## Reproducing

```sh
node tools/jit-spike/bench.mjs mandel            # sieve | mandel | sort | interp | blit
node tools/jit-spike/coverage.mjs <folder> <program.exe>
```

The profile: build a copy of the core with `-DCMAKE_EXE_LINKER_FLAGS=--profiling-funcs` (outside `js/core`, which the
build overwrites) and run a program under `node --cpu-prof`. The statistics: apply `instrument.patch` to such a copy;
it exports `st_blocks`, `st_ops`, `st_smc` and `st_reset`.
