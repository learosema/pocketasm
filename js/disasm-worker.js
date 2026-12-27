// disasm-worker.js - turns executables into source outside the page's thread (a big .EXE takes several seconds):
// { bytes, org, name } -> { out } (disassembleToSource's result) or { error }.
import { disassembleToSource } from './disasm-source.js';

onmessage = (e) => {
  const { bytes, org, name } = e.data;
  try {
    const { text, ok, code, data } = disassembleToSource(bytes, { org, name });
    postMessage({ out: { text, ok, code, data } });
  } catch (err) { postMessage({ error: err.message }); }
};
