// Shared driver for the instruction-level differential tests against a real assembler (nasm or fasm).
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { hexs } from './helpers.mjs';

const MARK = 'ASMT';

/**
 * Reference assembler descriptor:
 *   name, header (lines before the code, ref side), mineHeader, toRef(line) -> ref syntax,
 *   build(srcPath, binPath) runs the tool, syntax (option for assemble()).
 */
export function makeTool({ name, cmd, args, header, mineHeader, toRef = (s) => s, syntax }) {
  const dir = mkdtempSync(join(tmpdir(), `asmtest-${name}-`));
  const build = (src) => {
    const f = join(dir, 'a.asm'), o = join(dir, 'a.bin');
    writeFileSync(f, src);
    try { execFileSync(cmd, args(f, o), { stdio: 'pipe' }); } catch { return null; }
    return [...readFileSync(o)];
  };
  return { name, header, mineHeader, toRef, syntax, build };
}

/**
 * Assemble every line with both assemblers (in chunks of 300, separated by a marker) and compare the bytes.
 * Returns { total, rejected, diffs: [{ line, mine, ref }] }. Lines the reference rejects are skipped.
 */
export function compareLines(tool, lines, chunk = 300) {
  const out = { total: 0, rejected: 0, diffs: [] };
  const marker = [...MARK].map((c) => c.charCodeAt(0));
  const runChunk = (part) => {
    const rsrc = [...tool.header], msrc = [...tool.mineHeader];
    part.forEach((l) => { rsrc.push(tool.toRef(l), `db '${MARK}'`); msrc.push(l, `db '${MARK}'`); });
    const bin = tool.build(rsrc.join('\n') + '\n');
    if (!bin) return false;
    const mine = assemble(msrc.join('\n'), tool.syntax ? { syntax: tool.syntax } : undefined);
    let pos = 0;
    part.forEach((l, i) => {
      let end = pos;
      while (end < bin.length && !marker.every((m, j) => bin[end + j] === m)) end++;
      const nb = bin.slice(pos, end);
      pos = end + 4;
      const lineNo = tool.mineHeader.length + 1 + i * 2;
      const mb = mine.stmts.filter((s) => s.line === lineNo).flatMap((s) => s.bytes);
      const er = mine.errors.filter((e) => e.line === lineNo);
      out.total++;
      if (er.length) out.diffs.push({ line: l, mine: 'ERROR ' + er[0].msg, ref: hexs(nb) });
      else if (nb.length !== mb.length || nb.some((b, j) => b !== mb[j])) out.diffs.push({ line: l, mine: hexs(mb), ref: hexs(nb) });
    });
    return true;
  };
  // The reference rejected some line: halve the chunk until the rejected lines are alone, and skip those. (A process
  // per line, for every line of a rejected chunk, was most of these tests' time.)
  const run = (part) => {
    if (runChunk(part)) return;
    if (part.length === 1) { out.rejected++; return; }
    const half = part.length >> 1;
    run(part.slice(0, half));
    run(part.slice(half));
  };
  for (let off = 0; off < lines.length; off += chunk) run(lines.slice(off, off + chunk));
  return out;
}

/** Each jump in its own program, with the target 0, 3, 130 and 300 bytes away. Returns { total, diffs }. */
export function compareJumps(tool, jumpLines) {
  const out = { total: 0, diffs: [] };
  for (const l of jumpLines) for (const gap of [0, 3, 130, 300]) {
    const rs = `${tool.header[0]}\norg 0x100\n${tool.toRef(l)}\n${gap ? `times ${gap} db 0x90\n` : ''}target: db 0\n`;
    const mode = tool.mineHeader.filter((h) => /^(bits|use)/.test(h)).join('\n');
    const ms = `${mode}\norg 0x100\n${l}\n${gap ? `db ${gap} dup (0x90)\n` : ''}target: db 0\n`;
    const nb = tool.build(rs);
    if (!nb) continue;
    const r = assemble(ms, tool.syntax ? { syntax: tool.syntax } : undefined);
    const mb = [...r.bytes];
    out.total++;
    if (r.errors.length || nb.length !== mb.length || nb.some((b, j) => b !== mb[j]))
      out.diffs.push({ line: `${l} (gap ${gap})`, mine: r.errors.length ? 'ERROR ' + r.errors[0].msg : hexs(mb), ref: hexs(nb) });
  }
  return out;
}

export const formatDiffs = (diffs, refName, limit = 40) =>
  diffs.slice(0, limit).map((d) => `${d.line}\n    mine: ${d.mine}\n    ${refName}: ${d.ref}`).join('\n');
