// The decode workers of a page: module workers over decode-worker.js, each with its own dcmnorm-wasm.

/** createDecodePool's createWorker; opts: {wasmModuleUrl?, wasmModule?} (the worker's dcmnorm-wasm). */
export function moduleWorkerFactory(opts = {}) {
  return () => {
    const worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" });
    worker.postMessage({ op: "init", ...(opts.wasmModuleUrl ? { wasmModuleUrl: opts.wasmModuleUrl } : {}), ...(opts.wasmModule ? { wasmModule: opts.wasmModule } : {}) });
    return worker;
  };
}
