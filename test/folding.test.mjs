// The text behind the editor's field while parts are folded (js/folding.js): places in both, changes, undo.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FoldedText, History } from '../js/folding.js';
import { sections } from '../js/sections.js';

const SRC = '; about a\na:\n nop\n ret\n\nb:\n inc ax\n ret\n\nc:\n call a\n call b\n ret';
/** SRC with the sections with these names folded. */
function folded(...names) {
  const t = new FoldedText(SRC);
  t.setSections(sections(SRC));
  for (const s of [...t.sections]) if (names.includes(s.name)) t.toggle(s);
  return t;
}
/** The field's text changes from the visible one: `del` characters before the cursor at `at` go, `ins` comes. */
function type(t, at, del, ins) {
  const after = t.visible.slice(0, at - del) + ins + t.visible.slice(at), c = t.change(after, at - del + ins.length);
  const opened = t.replace(c.a, c.b, c.ins);
  return { opened, same: t.visible === after };
}

describe('folding', () => {
  it('a folded section shows its label only; the comment above it folds too', () => {
    const t = folded('a', 'b');
    assert.equal(t.visible, 'a:\n\nb:\n\nc:\n call a\n call b\n ret');
    assert.deepEqual(t.rows, [1, 4, 5, 8, 9, 10, 11, 12]);
    assert.equal(t.text, SRC);
    assert.equal(t.rowOf(0), 0); assert.equal(t.rowOf(3), 0); assert.equal(t.rowOf(6), 2); assert.equal(t.rowOf(9), 4);
  });
  it('places: from the field to the text and back; a hidden one is the end of the visible line', () => {
    const t = folded('a', 'b');
    for (let v = 0; v <= t.visible.length; v++) {
      assert.equal(t.vis(t.full(v)), v);
      if (v < t.visible.length && t.visible[v] !== '\n') assert.equal(t.text[t.full(v)], t.visible[v]);
    }
    assert.equal(t.vis(0), 2); assert.equal(t.vis(SRC.indexOf('nop')), 2);
  });
  it('typing elsewhere leaves the folds; they move along', () => {
    const t = folded('b');
    assert.deepEqual(type(t, 0, 0, 'x\ny\n'), { opened: false, same: true });
    assert.equal(t.text, 'x\ny\n' + SRC);
    assert.equal(t.line(t.folds[0].line), 'b:');
    assert.deepEqual(type(t, 4, 4, ''), { opened: false, same: true });
    assert.equal(t.text, SRC);
    assert.equal(t.line(t.folds[0].line), 'b:');
  });
  it('typing in a folded line opens it, and the hidden lines stay', () => {
    let t = folded('b'), at = t.visible.indexOf('b:') + 2;
    assert.equal(type(t, at, 0, '\n').opened, true); // Enter behind the label: the next line is empty too
    assert.equal(t.text, SRC.replace('b:\n', 'b:\n\n'));
    t = folded('b');
    assert.equal(type(t, at, 1, '').opened, true);
    assert.equal(t.text, SRC.replace('b:', 'b'));
    t = folded('b'); // Backspace at the start of the line below: joined with the last hidden line
    assert.equal(type(t, at + 1, 1, '').opened, true);
    assert.equal(t.text, SRC.replace(' inc ax\n ret\n\n', ' inc ax\n ret\n'));
  });
  it('deleting across a folded part deletes its hidden lines', () => {
    const t = folded('b'), from = t.visible.indexOf('\nb:'), to = t.visible.indexOf('c:');
    type(t, to, to - from, '');
    assert.equal(t.text, '; about a\na:\n nop\n ret\nc:\n call a\n call b\n ret');
  });
  it('segments around routines: the outer one hides the inner ones, which stay folded', () => {
    const src = 'segment x\na:\n nop\n ret\n\nb:\n nop\n ret\nsegment y\nd:\n nop\n ret', t = new FoldedText(src);
    t.setSections(sections(src)); t.foldAll(true);
    assert.equal(t.visible, 'segment x\nsegment y');
    t.toggle(t.sectionOn(0));
    assert.equal(t.visible, 'segment x\na:\n\nb:\nsegment y');
    assert.equal(t.openAt(10), true);
    assert.equal(t.visible, 'segment x\na:\n\nb:\nsegment y\nd:\n nop\n ret');
    assert.equal(t.toFold(10).name, 'd');
    t.foldAll(false);
    assert.equal(t.visible, src);
  });
  it('sections found anew: folds of sections that are gone open', () => {
    const t = folded('a', 'b');
    t.setSections(sections(SRC).filter((s) => s.name !== 'a'));
    assert.deepEqual(t.folds.map((f) => f.name), ['b']);
  });
  it('random changes, folds and undo: the text is what a plain string would be', () => {
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    for (let round = 0; round < 60; round++) {
      const t = folded(), h = new History(), states = [SRC];
      for (let i = 0; i < 40; i++) {
        if (rnd(4) === 0) t.setSections(sections(t.text));
        for (const s of [...t.sections]) if (rnd(3) === 0) t.toggle(s);
        assert.deepEqual(t.sections.filter((s) => s.start > s.line || s.line > s.end || s.end >= t.lineCount), []);
        const b = rnd(t.visible.length + 1), del = rnd(3) ? 0 : rnd(Math.min(b, 12) + 1), ins = ['x', '\n', ' nop\n', 'q:\n ret\n', ''][rnd(5)];
        const cut = t.visible.slice(b - del, b), end = t.full(b), from = cut === '\n' ? end - 1 : t.full(b - del), old = t.text;
        const c = t.change(t.visible.slice(0, b - del) + ins + t.visible.slice(b), b - del + ins.length);
        const want = old.slice(0, from) + ins + old.slice(end);
        if (cut === ins) continue; // (nothing changed)
        h.add(c.a, old.slice(c.a, c.b), c.ins, i * 5000);
        t.replace(c.a, c.b, c.ins);
        // (what the change removed and put back at its edges doesn't count, unless hidden lines are in between)
        if (!t.folds.length && old.length === t.text.length - ins.length + (end - from)) assert.equal(t.text, want);
        states.push(t.text);
        assert.equal(t.rows ? t.rows.map((l) => t.line(l)).join('\n') : t.text, t.visible);
      }
      for (let k = states.length - 1; k > 0; k--) { const c = h.undo(); t.replace(c.a, c.b, c.ins); assert.equal(t.text, states[k - 1]); }
      for (let k = 1; k < states.length; k++) { const c = h.redo(); t.replace(c.a, c.b, c.ins); assert.equal(t.text, states[k]); }
    }
  });
  it('undo: typing is one step until a pause or a new line; so is Backspace', () => {
    const h = new History();
    h.add(0, '', 'a', 0); h.add(1, '', 'b', 100); h.add(2, '', 'c', 5000); h.add(3, '', '\n', 5100); h.add(3, '\n', '', 5200); h.add(2, 'c', '', 5300);
    assert.deepEqual(h.undo(), { a: 2, b: 2, ins: 'c\n' });
    assert.deepEqual(h.undo(), { a: 3, b: 4, ins: '' });
    assert.deepEqual(h.undo(), { a: 2, b: 3, ins: '' });
    assert.deepEqual(h.redo(), { a: 2, b: 2, ins: 'c' });
    assert.deepEqual(h.undo(), { a: 2, b: 3, ins: '' });
    assert.deepEqual(h.undo(), { a: 0, b: 2, ins: '' });
    assert.equal(h.undo(), null);
  });
});
