// The Max speed (js/core/pace.js): instructions per frame that keep this device at about 70 % busy in real time.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adaptIpf, AUTO_MIN, AUTO_MAX } from '../js/core/pace.js';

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
  it('stays within its limits', () => {
    assert.equal(adaptIpf(AUTO_MIN, 100, 100, true), AUTO_MIN);
    assert.equal(adaptIpf(AUTO_MAX, 0, 100), AUTO_MAX);
  });
});
