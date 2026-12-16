// The workers of a page: module workers over decode-worker.js, and the registration's own over registration-worker.js,
// each with its own dcmnorm-wasm.

import { REGISTRATION_WORKER } from "./wasm-module.js";

function initialised(worker, opts) {
  const init = { op: "init" };
  if (opts.wasmModuleUrl) init.wasmModuleUrl = opts.wasmModuleUrl;
  if (opts.wasmModule) init.wasmModule = opts.wasmModule;
  worker.postMessage(init);
  return worker;
}

/** createDecodePool's createWorker; opts: {wasmModuleUrl?, wasmModule?} (the worker's dcmnorm-wasm). */
export function moduleWorkerFactory(opts = {}) {
  return () => initialised(new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" }), opts);
}

/** createRegistrar's createWorker (registration-jobs.js); opts as moduleWorkerFactory's. */
export function registrationWorkerFactory(opts = {}) {
  const url = new URL("./registration-worker.js", import.meta.url);
  return () => initialised(new Worker(url, { type: "module", name: REGISTRATION_WORKER }), opts);
}
