// The decode workers of a page: module workers over decode-worker.js, each with its own instance of dcmnorm-wasm, whose
// compiled module the page gives them (wasm-module.js).
import { glueUrl, wasmFile } from "./wasm-module.js";

/**
 * Gives a worker that was just started its first message (decode-worker.js serveWorker): the module, once the page has
 * it. A page whose policy lets only workers load or compile it leaves that to them.
 */
export function initialised(worker, { wasmModuleUrl, wasmModule, onWasmProgress } = {}) {
  const init = { op: "init", ...(wasmModuleUrl ? { wasmModuleUrl } : {}) };
  const give = (more) => worker.postMessage({ ...init, ...more });
  if (wasmModule) give({ wasmModule });
  else
    wasmFile(glueUrl(wasmModuleUrl), onWasmProgress).then(
      (module) => give({ wasmModule: module }),
      ({ message, isSilent, isForbidden }) => give(isForbidden ? {} : { error: { message, isSilent } }),
    );
  return worker;
}

/**
 * createDecodePool's createWorker; opts: {wasmModuleUrl?, wasmModule?} (the worker's dcmnorm-wasm),
 * onWasmProgress?(bytes of it that have arrived).
 */
export function moduleWorkerFactory(opts = {}) {
  return () => initialised(new Worker(new URL("./worker-start.js", import.meta.url), { type: "module" }), opts);
}
