// Finds a running program's loops and runs those that can on several machines (#227). LoopRunner.run() is used in place
// of machine.run(): the same results, the same machine, just sooner.
//
// Candidates are the backward branches in the code the JIT compiles. Only one the program is seen in again and again is
// tried: the runner arms it (run() then stops at its head) and gives it to the pool, which checks everything. A loop
// that turns out wrong for it, or not worth it, is never tried again. Trying costs little: its first iterations run here
// in any case.

const SLICE = 1_000_000;    // instructions between two looks at where the program is
const SAMPLES = 64;         // the latest looks
const HOT = 4;              // of which a loop must hold this many
const LONGEST = 200_000;    // instructions an iteration may take (more: an outer loop)
const AT_LEAST = 2_000_000; // instructions a loop must have left, after its first few iterations, to be worth it
const PATIENCE = 50;        // slices an armed loop may stay unreached
// Instructions a frame (the CPU speed) below which nothing is tried: the timer then ticks so often that chunks don't fit
// between two ticks. Max starts below that and finds its way up: a loop must not be judged meanwhile.
const SLOWEST = 1_000_000;
const STRIKES = 3;          // short visits (under twice AT_LEAST) before a loop is given up

export class LoopRunner {
  /** `log(text)` hears what is tried and why it's given up. */
  constructor(machine, pool, { log = () => {}, longest = LONGEST, atLeast = AT_LEAST, slice = SLICE } = {}) {
    Object.assign(this, { m: machine, pool, log, longest, atLeast, slice });
    this.stats = { iterations: 0, serial: 0, tried: 0, given_up: 0 };
    this.reset();
    machine.onRegion = (region) => this.consider(region);
  }

  /** A new program. */
  reset() {
    this.loops = new Map(); // id -> { cs, head, exit, out: given up }
    this.samples = [];
    this.armed = null;
    this.quiet = 0;
  }

  /** Stops watching; the machine runs as ever. */
  close() {
    this.disarm();
    this.m.onRegion = null;
  }

  consider(region) {
    for (const bb of region.blocks) {
      const x = bb.list.at(-1);
      // (a conditional branch back: the loop is left by not taking it)
      if (!x || (x.op !== 'jcc' && x.op !== 'loop') || x.target >= x.addr) continue;
      const id = `${bb.cs}:${x.target}:${x.addr}`;
      if (!this.loops.has(id)) this.loops.set(id, { id, cs: bb.cs, head: x.target, exit: (x.addr + x.len) & 0xffff, out: false });
    }
  }

  /** Arms the hottest loop not yet given up: the one that holds most of the looks, the longer one of two alike. */
  choose() {
    if (this.m.ipf < SLOWEST) { this.disarm(); return; }
    if (this.armed || this.samples.length < HOT) return;
    let best = null, most = HOT - 1;
    for (const l of this.loops.values()) {
      if (l.out) continue;
      let n = 0;
      for (const [cs, ip] of this.samples) if (cs === l.cs && ip >= l.head && ip < l.exit) n++;
      if (n > most || (n === most && best && l.exit - l.head > best.exit - best.head)) { best = l; most = n; }
    }
    if (!best) return;
    this.armed = best;
    this.quiet = 0;
    this.m.setLoop({ cs: best.cs, head: best.head, exit: best.exit });
    this.m.loopLeft = 0;
  }

  disarm() {
    if (this.armed) this.m.setLoop(null);
    this.armed = null;
  }

  giveUp(why) {
    const l = this.armed;
    l.out = true;
    this.stats.given_up++;
    this.log(`loop at ${hex(l.cs)}:${hex(l.head)} stays on one machine: ${why}`);
    this.disarm();
  }

  /**
   * Like machine.run(budget); resolves to what run() returns. A loop on the helpers is left for later at the end of a
   * batch once the budget is used up, or when `wanted()` says the machine is needed.
   */
  async run(budget, wanted = null) {
    const m = this.m, end = m.cpu.icount + budget;
    this.pause = () => m.cpu.icount >= end || !!wanted?.();
    while (m.cpu.icount < end && !(wanted?.())) {
      this.choose();
      const res = m.run(Math.min(this.slice, end - m.cpu.icount));
      if (res === 'loop') {
        const l = this.armed;
        if (m.cpu.s[1] === l.cs && m.cpu.ip === l.head) await this.take(l);
        else m.passLoopExit(); // (standing at the exit)
        continue;
      }
      if (res !== 'ok') return res;
      this.samples.push([m.cpu.s[1], m.cpu.ip]);
      if (this.samples.length > SAMPLES) this.samples.shift();
      if (this.armed && ++this.quiet > PATIENCE) this.disarm(); // (not come by: another may have a turn)
    }
    return 'ok';
  }

  /** The machine stands at the armed loop's head. */
  async take(l) {
    this.quiet = 0;
    this.stats.tried++;
    // (one that has paid before isn't asked again how much is left: a frame's loop comes round all the time)
    const before = this.m.cpu.icount;
    const r = await this.pool.run(this.m, { cs: l.cs, head: l.head, exit: l.exit }, { keep: true, longest: this.longest, atLeast: l.paid ? 0 : this.atLeast, shape: l.shape, pause: this.pause });
    // (how long it was and where it stopped, for the next visit; a shape that doesn't fit only costs time)
    l.shape = r.shape ?? l.shape;
    l.paid ||= r.iterations > 0;
    // copying the memory to the helpers costs a few million instructions' time: a loop that does less a visit doesn't pay
    if (r.status === 'paused') { this.stats.iterations += r.iterations; this.stats.serial += r.serial; return; } // (still armed)
    if (r.status === 'done' && this.m.cpu.icount - before < 2 * this.atLeast) l.short = (l.short ?? 0) + 1;
    else l.short = 0;
    if (l.short >= STRIKES) { this.stats.iterations += r.iterations; this.stats.serial += r.serial; this.giveUp('its visits are too short to pay'); return; }
    this.stats.iterations += r.iterations;
    this.stats.serial += r.serial;
    if (r.status === 'rejected') this.giveUp(r.reason);
    else if (r.status === 'done') {
      if (!r.iterations) this.giveUp('it ends before it pays');
      else this.m.passLoopExit();
    } else if (r.result === 'ok') this.giveUp('it goes on and on without coming round'); // (two loops with one head)
    else this.disarm(); // (run() had something else to say: it will again)
  }
}

const hex = (v) => v.toString(16).toUpperCase().padStart(4, '0');
