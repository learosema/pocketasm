// A helper machine in a Web Worker (#227), started by the emulator's worker.
import { Helper } from './helper.js';

const helper = new Helper();
onmessage = ({ data: { id, message } }) => {
  try { postMessage({ id, result: helper.handle(message) }); } catch (err) { postMessage({ id, error: err.message }); }
};
postMessage({ ready: true }); // (messages that came while the core loaded may be lost: the pool waits for this)
