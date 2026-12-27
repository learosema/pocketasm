// Help → About (js/about.js): the version in readable parts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { aboutVersion } from '../js/about.js';

describe('about', () => {
  it('reads the day out of the TrunkVer and leaves the CI run away', () => {
    const v = '20261226201210.0.0-g5688d0c-123-1';
    assert.deepEqual(aboutVersion({ version: v, channel: 'release' }),
      { name: 'PocketASM', version: '20261226201210.0.0-g5688d0c', dateLabel: 'Released', date: '26 December 2026', copy: `PocketASM ${v}` });
    const dev = aboutVersion({ version: v, channel: 'dev' });
    assert.equal(dev.dateLabel, 'Built');
    assert.equal(dev.name, 'PocketASM (DEV)');
    assert.equal(dev.copy, `PocketASM (DEV) ${v}`);
  });

  it('calls a build without a version a local copy', () => {
    assert.deepEqual(aboutVersion({ version: 'local', channel: 'local' }), { name: 'PocketASM', version: 'Local copy', dateLabel: '', date: '', copy: 'PocketASM (local copy)' });
  });
});
