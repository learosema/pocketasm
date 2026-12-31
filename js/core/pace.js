// core/pace.js - the "Max" speed: as many instructions per video frame as this device can run in real time.
//
// The worker measures, over windows of about 100 ms, how much of the real time it was busy (running the machine,
// snapshots, sound) and how many instructions it ran meanwhile: instructions per busy millisecond, what this device can
// do with the program's current work. adaptIpf() aims at 70 % of it, at once down when the device falls behind, up step
// by step. Instructions don't all cost the same: a tight loop polling a port runs many times faster than the work
// between the polls. So the speed is held to what the harder work of the last few seconds allowed (a low percentile of
// the recent windows: one slow window, a garbage collection, doesn't count): no racing ahead while the program polls,
// then falling behind when it gets busy (the dropped time is what makes the sound stutter). A window with little busy
// time (the program mostly waited in hlt, or the device is far faster than the speed) measures the device roughly:
// it may raise the speed step by step up to what it measured, never lower it. Its measurement joins the history only
// when it is above what the history allows: else one slow window (compiling, at a program's start) would stay the
// ceiling for as long as all later windows are light.

export const AUTO_MIN = 20000, AUTO_MAX = 10000000, AUTO_START = 300000, AUTO_WINDOW_MS = 100;
const TARGET = 0.7;
const IDLE = 0.3;      // below this share of busy time a window doesn't measure the device
const HISTORY = 50;    // windows remembered (5 s)
const PERCENTILE = 0.2;

/**
 * The next ipf from the current one, the busy time and the length of the window (ms), whether work was dropped, the
 * instructions run in the window, and `history` (an array the caller keeps between calls). Without `ran`: from the
 * busy share alone.
 */
export function adaptIpf(ipf, busy, span, dropped = false, ran = 0, history = []) {
  if (!(span > 0)) return ipf;
  const load = busy / span;
  let next;
  if (ran > 0 && busy > 0) {
    const fits = TARGET * (ran / busy) * 1000 / 70; // the ipf at which the device would have been busy TARGET of the time
    // a light window (little busy time) measures roughly: it can only raise the speed (and the history's ceiling)
    const light = load < IDLE && !dropped;
    const low = () => [...history].sort((a, b) => a - b)[Math.floor((history.length - 1) * PERCENTILE)];
    if (!light || fits > low()) { history.push(fits); if (history.length > HISTORY) history.shift(); }
    const ceiling = history.length ? low() : fits;
    next = Math.min(ipf * 1.1, ceiling);
    if (light) next = Math.max(ipf, Math.min(next, fits));
    else if (fits < ipf) next = Math.min(next, fits); // falling behind now: down to what fits at once
    next = Math.max(next, ipf * 0.5);
  } else {
    let f = Math.min(1.1, Math.max(0.8, TARGET / Math.max(load, 0.01)));
    if (dropped) f = Math.min(f, 0.8);
    next = ipf * f;
  }
  return Math.round(Math.min(AUTO_MAX, Math.max(AUTO_MIN, next)) / 1000) * 1000;
}
