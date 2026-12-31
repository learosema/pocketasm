// The Max speed (js/core/pace.js): instructions per frame that keep this device at about 70 % busy in real time.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adaptIpf, AUTO_START, AUTO_MIN, AUTO_MAX } from '../js/core/pace.js';

describe('Max speed', () => {
  it('slows down quickly when the device falls behind, speeds up step by step while there is room', () => {
    assert.equal(adaptIpf(300000, 95, 100), 240000, 'busy 95 %: -20 %');
    assert.equal(adaptIpf(300000, 50, 100, true), 240000, 'work dropped: -20 %');
    assert.equal(adaptIpf(300000, 70, 100), 300000, 'on target: stays');
    assert.equal(adaptIpf(300000, 10, 100), 330000, 'idle: +10 % at most');
  });
  it('settles where a simulated device runs at 70 %', () => {
    // a device that runs 20 M instructions per second: busy share = ipf * 70 / 20e6
    let ipf = 300000;
    for (let i = 0; i < 60; i++) ipf = adaptIpf(ipf, (ipf * 70 / 20e6) * 100, 100, ipf * 70 > 20e6);
    assert.ok(Math.abs(ipf * 70 - 14e6) < 1.5e6, `about 14 M/s: ${ipf * 70}`);
  });
  // a device running `mips` M instructions per second: one 100 ms window at `ipf`, busy for what the program runs
  // (`work`: the share of each frame it computes instead of waiting in hlt), dropping what doesn't fit into 100 ms
  const window = (ipf, mips, work = 1) => {
    const want = ipf * 7 * work, can = mips * 1e5;
    const ran = Math.min(want, can);
    return [ran / (mips * 1e3), 100, want > can, ran];
  };
  it('never runs faster than the device has shown it can (no racing ahead while the program waits)', () => {
    let ipf = 300000, max = 0;
    const h = [];
    for (let i = 0; i < 200; i++) {
      const work = i % 20 < 10 ? 0.15 : 1; // waiting a while, then busy a while (a demo between and in its scenes)
      ipf = adaptIpf(ipf, ...window(ipf, 20, work), h);
      if (i > 40) max = Math.max(max, ipf);
    }
    assert.ok(max * 70 <= 20e6, `never above the device's 20 M/s: ${max * 70}`);
    assert.ok(Math.abs(ipf * 70 - 14e6) < 1.5e6, `about 14 M/s: ${ipf * 70}`);
  });
  it('falls at once to what fits when the device falls behind, and comes back after a hiccup', () => {
    let ipf = 200000;
    const h = [];
    for (let i = 0; i < 20; i++) ipf = adaptIpf(ipf, ...window(ipf, 20), h);
    ipf = adaptIpf(ipf, ...window(ipf, 10), h); // the device runs at half speed for a moment (garbage collection, a busy tab)
    assert.equal(ipf, 100000, 'down to 70 % of 10 M/s in one step');
    let n = 0;
    while (ipf < 190000 && n < 30) { ipf = adaptIpf(ipf, ...window(ipf, 20), h); n++; }
    assert.ok(n <= 8, `back near 14 M/s within a second: ${n} windows`);
  });
  it('holds to what the harder work allows when a cheap polling loop alternates with it', () => {
    // polling a port in a tight loop runs 10x as many instructions per millisecond as the work between the polls:
    // the polling windows must not lift the speed above what the work can sustain (it would fall behind each time)
    let ipf = 200000, drops = 0;
    const h = [];
    for (let i = 0; i < 300; i++) {
      const [busy, span, dropped, ran] = window(ipf, i % 10 < 5 ? 200 : 20);
      if (i > 50 && dropped) drops++;
      ipf = adaptIpf(ipf, busy, span, dropped, ran, h);
    }
    assert.ok(drops <= 3, `falls behind rarely once settled: ${drops} windows`);
    assert.ok(ipf * 70 >= 12e6, `still about 70 % of the work's 20 M/s: ${ipf * 70}`);
  });
  it('keeps the speed while the program mostly waits (says little about the device)', () => {
    assert.equal(adaptIpf(300000, 10, 100, false, 100000), 300000);
  });
  it('speeds up on a device far faster than the start speed (a light load is not waiting)', () => {
    // 2000 M/s: at the start speed (21 M/s) the device is 1 % busy
    let ipf = AUTO_START;
    const h = [];
    for (let i = 0; i < 80; i++) ipf = adaptIpf(ipf, ...window(ipf, 2000), h);
    assert.equal(ipf, AUTO_MAX, `up from 21 M/s to the limit: ${ipf * 70 / 1e6} M/s`);
  });
  it('forgets one slow window at the start (compiling) when all later ones are light', () => {
    // the first window: busy 77 of 110 ms for 2.3 M instructions; then a device that does 200 M/s
    let ipf = AUTO_START;
    const h = [];
    ipf = adaptIpf(ipf, 77, 110, false, 2.3e6, h);
    for (let i = 0; i < 100; i++) ipf = adaptIpf(ipf, ...window(ipf, 200), h);
    assert.ok(Math.abs(ipf * 70 - 140e6) < 15e6, `about 140 M/s: ${ipf * 70 / 1e6}`);
  });
  it('stays within its limits', () => {
    assert.equal(adaptIpf(AUTO_MIN, 100, 100, true), AUTO_MIN);
    assert.equal(adaptIpf(AUTO_MAX, 0, 100), AUTO_MAX);
    assert.equal(adaptIpf(AUTO_MIN, 100, 100, true, 1000), AUTO_MIN);
    assert.equal(adaptIpf(AUTO_MAX, 50, 100, false, 1e9), AUTO_MAX);
  });
});
