// The browser tests in parts that run side by side (CI: one job each): node test/e2e/part.mjs A|B|C|D
// A part is the top-level describes and tests of "UI (browser)" whose names start like this. D is the rest, so a new
// one lands there by itself. Keep the parts about equally long (node --test --test-reporter=spec shows the times).
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PARTS = {
  A: 'wide screen|settings and themes|desktop: menu bar.*?window|project settings|debugger:|debugger in protected mode:',
  B: 'phone without the File System Access API|projects|a folder of the device as project|MIDI|DOS files|\\.exe output|running programs without source|opening programs from anywhere|game input|WebGL screen:|saved states:',
  C: 'a folder of the device as a disk',
};
const pattern = (names) => `/^UI \\(browser\\) (${names})( |$)/`;

const part = process.argv[2]?.toUpperCase();
if (!(part in PARTS) && part !== 'D') {
  console.error('usage: node test/e2e/part.mjs A|B|C|D');
  process.exit(2);
}
const filter = part === 'D' ? Object.values(PARTS).map((n) => `--test-skip-pattern=${pattern(n)}`) : [`--test-name-pattern=${pattern(PARTS[part])}`];
const dir = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).map((f) => dir + f);
process.exit(spawnSync(process.execPath, ['--test', '--test-timeout=480000', ...filter, ...files], { stdio: 'inherit' }).status ?? 1);
