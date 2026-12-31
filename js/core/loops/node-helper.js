// A helper machine in a Node worker thread (the app will have a Web Worker of its own).
import { parentPort } from 'node:worker_threads';
import { Helper } from './helper.js';

const helper = new Helper();
parentPort.on('message', ({ id, message }) => {
  try { parentPort.postMessage({ id, result: helper.handle(message) }); } catch (err) { parentPort.postMessage({ id, error: err.message }); }
});
