// disks.js - folders of this device that a project uses as drives ("disks"), next to the project itself (C:).
//
// A disk belongs to this browser, not to pasm.json: a page can only open a folder that was picked here. So the project's
// record (project.js, `meta`) has them: meta.disks = [{ id, letter, handle, trusted }]. The worker reads the folder when a program
// needs something from it (core/diskdrive.js). Programs write into a copy, so at first only the permission to read is asked for; writing
// it to the folder needs more (`trusted`: programs may change the folder, it's written without asking).

const LETTERS = [...'DEFGHIJKLMNOPQRSTUVWXYZ'];

/** Can this browser open folders of the device? (Chrome and Edge) */
export const canAddDisks = () => 'showDirectoryPicker' in globalThis;

/** The letters that pasm.json's "drives" use. */
export function projectLetters(config) {
  const drives = config.drives && typeof config.drives === 'object' ? Object.keys(config.drives) : [];
  return new Set(drives.map((k) => k.replace(/:$/, '').toUpperCase()));
}

/**
 * The drive letter each disk gets: its own, unless the project (`taken`) or an earlier disk has it, then the next free
 * one. Returns [{ disk, letter }] (letter: null if there's none left).
 */
export function placeDisks(disks, taken) {
  const used = new Set(taken), out = new Map();
  for (const disk of disks) if (!used.has(disk.letter)) { used.add(disk.letter); out.set(disk, disk.letter); }
  for (const disk of disks) if (!out.has(disk)) { const l = LETTERS.find((x) => !used.has(x)) ?? null; used.add(l); out.set(disk, l); }
  return disks.map((disk) => ({ disk, letter: out.get(disk) }));
}
/** The next free letter, or undefined. */
export const freeLetter = (used) => LETTERS.find((l) => !used.has(l));

/** May the folder be read now? After a restart the browser usually wants to be asked again. */
export async function allowed(disk, mode = 'read') {
  try { return !disk.handle.queryPermission || (await disk.handle.queryPermission({ mode })) === 'granted'; } catch { return false; }
}
/** Asks for the permission (call it from a click). */
export async function askFor(disk, mode = 'read') {
  try { return !disk.handle.requestPermission || (await disk.handle.requestPermission({ mode })) === 'granted'; } catch { return false; }
}
