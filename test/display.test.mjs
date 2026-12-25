// Whole-factor scaling (display.js): the biggest picture with a shape close to 4:3.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { integerFactors } from '../js/display.js';

describe('integer scaling', () => {
  it('scales 320x200 by whole factors, with taller pixels for 4:3', () => {
    assert.deepEqual(integerFactors(320, 200, 1920, 1440), [6, 7]); // 1920x1400: 3% off 4:3, bigger than the exact 5x6
    assert.deepEqual(integerFactors(320, 200, 960, 720), [3, 3]);   // 960x600: 3:4 too tall doesn't fit, square pixels
  });
  it('640x480 is square already; 720x400 text gets the closest shape that fits', () => {
    assert.deepEqual(integerFactors(640, 480, 1920, 1440), [3, 3]);
    assert.deepEqual(integerFactors(720, 400, 1440, 1080), [2, 2]);
  });
  it('nothing fits: null (the picture is then scaled normally)', () => {
    assert.equal(integerFactors(800, 600, 640, 480), null);
  });
});
