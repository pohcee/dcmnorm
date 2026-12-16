// The decode workers of a page: module workers over decode-worker.js, each with its own dcmnorm-wasm.

/** createDecodePool's createWorker; opts: {wasmModuleUrl?, wasmModule?} (the worker's dcmnorm-wasm). */
export function moduleWorkerFactory(opts = {}) {
  return () => {
    const worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" });
    const init = { op: "init" };
    if (opts.wasmModuleUrl) init.wasmModuleUrl = opts.wasmModuleUrl;
    if (opts.wasmModule) init.wasmModule = opts.wasmModule;
    worker.postMessage(init);
    return worker;
  };
}
