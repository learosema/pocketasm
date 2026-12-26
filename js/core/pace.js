// core/pace.js - the "Max" speed: as many instructions per video frame as this device can run in real time.
//
// The worker measures, over windows of about 100 ms, how much of the real time it was busy (running the machine,
// snapshots, sound). adaptIpf() aims at 70 % of it: it slows down quickly when the device falls behind (busy most of
// the time, or work had to be dropped) and speeds up step by step while there's room. Programs that mostly wait then
// get more speed, until they get busy again.

export const AUTO_MIN = 20000, AUTO_MAX = 1000000, AUTO_START = 300000, AUTO_WINDOW_MS = 100;
const TARGET = 0.7;

/** The next ipf from the current one, the busy time and the length of the window (ms), and whether work was dropped. */
export function adaptIpf(ipf, busy, span, dropped = false) {
  if (!(span > 0)) return ipf;
  const load = busy / span;
  let f = Math.min(1.1, Math.max(0.8, TARGET / Math.max(load, 0.01)));
  if (dropped) f = Math.min(f, 0.8);
  return Math.round(Math.min(AUTO_MAX, Math.max(AUTO_MIN, ipf * f)) / 1000) * 1000;
}
