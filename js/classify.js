// classify.js - code or data (#123)? For bytes that nothing visible leads to, disasm-source.js asks a small trained model
// (logistic regression) instead of fixed rules: what the bytes decode to, as numbers, each with a weight; their sum says
// how likely it is code. The weights are in classify-model.js, made by tools/train-classifier.mjs.

import { disasm } from './disasm.js';

const isText = (c) => c >= 0x20 && c < 0x7f;

/**
 * What the code starting at sg:ip0 would be: followed through its jumps up to ret / jmp / known code. null if it can't
 * be code at all (bytes that don't decode, that cross known instructions, jumps out of the program or into the middle of
 * one). env: { at(p), N, insns, owner, relocAt } of the program. Returns { positions: [[p, length]], features: Map }.
 */
export function region(env, sg, ip0, framed = false) {
  const { at, N, insns, owner, relocAt } = env;
  const seen = new Map(), todo = [ip0], used = new Set(), counts = new Map();
  let text = 0, zeros = 0, ends = 0, jumps = 0, toKnown = 0;
  const count = (k) => counts.set(k, (counts.get(k) ?? 0) + 1);
  while (todo.length) {
    let ip = todo.pop(), ah = -1, before = '^';
    for (;;) {
      const p = sg * 16 + ip;
      if (p >= N) return null;
      if (seen.has(p) || insns.has(p)) { ends++; break; }
      if (owner[p] !== -1 || used.has(p) || relocAt.has(p) || seen.size > 4000) return null;
      const d = disasm((k) => at(p + k), ip), t = d.text;
      if (d.bad || p + d.len > N || ip + d.len > 0xffff) return null;
      for (let k = 0; k < d.len; k++) {
        if (owner[p + k] !== -1 || used.has(p + k)) return null;
        used.add(p + k);
        if (isText(at(p + k))) text++;
        if (at(p + k) === 0) zeros++;
      }
      seen.set(p, d.len);
      // the instruction, with what tells code from data apart: its interrupt, a memory operand, a prefix
      const word = t.startsWith('int ') ? (at(p + 1) > 0x7f ? 'int high' : 'int') : /^(rep\w*|lock|[c-g]s|ss|o32|a32) /.test(t) ? t.split(' ', 2).join(' ') : d.mnem;
      const kind = word + (t.includes('[') ? ' []' : '');
      count(kind); count(before + ' ' + d.mnem);
      before = d.mnem;
      if (at(p) === 0 && at(p + 1) === 0) count('two zeros');
      if (/^(ret|retf|iretw?|iretd)\b/.test(t)) { if (/ 0x/.test(t) && (at(p + 1) & 1 || at(p + 2))) count('odd ret'); ends++; break; }
      if (d.target !== undefined) {
        const tp = sg * 16 + d.target;
        if (tp >= N || (!insns.has(tp) && !seen.has(tp) && owner[tp] !== -1)) return null;
        jumps++;
        if (insns.has(tp)) toKnown++;
        if (!/^call/.test(t)) todo.push(d.target);
      }
      if (/^jmp/.test(t)) { ends++; break; }
      const m = /^mov a([hx]),(0x[0-9a-f]+)$/.exec(t);
      if (m) ah = m[1] === 'h' ? Number(m[2]) : Number(m[2]) >> 8;
      else if (t === 'int 0x20' || (t === 'int 0x21' && (ah === 0x4c || ah === 0x31 || ah === 0))) { ends++; break; }
      else if (/\b(ah|ax|eax)\b|^(int|call)/.test(t)) ah = -1;
      ip += d.len;
    }
  }
  if (!ends || !seen.size) return null;
  const n = seen.size, features = new Map([...counts].map(([k, c]) => [k, c / n])); // (shares, not counts)
  features.set('=text', text / used.size);
  features.set('=zeros', zeros / used.size);
  features.set('=jumps known', jumps ? toKnown / jumps : 0);
  features.set('=jumps', jumps / n);
  features.set('=length', Math.log2(1 + n) / 10);
  features.set('=one instruction', n === 1 ? 1 : 0);
  features.set('=framed', framed ? 1 : 0);
  return { positions: [...seen], features };
}

/** 0 .. 1: how likely the region is code. model: { bias, weights: { feature: weight } }. */
export function probability(features, model) {
  let z = model.bias;
  for (const [k, v] of features) z += (model.weights[k] ?? 0) * v;
  return 1 / (1 + Math.exp(-z));
}
