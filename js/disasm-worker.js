// disasm-worker.js - turns executables into source outside the page's thread (a big .EXE takes several seconds):
// { bytes, org, name, dataFile } -> { out } (disassembleToSource's result) or { error }.
import { disassembleToSource } from './disasm-source.js';

onmessage = (e) => {
  const { bytes, org, name, dataFile } = e.data;
  try {
    const { text, ok, code, data, dataBytes } = disassembleToSource(bytes, { org, name, dataFile });
    postMessage({ out: { text, ok, code, data, dataBytes } });
  } catch (err) { postMessage({ error: err.message }); }
};
