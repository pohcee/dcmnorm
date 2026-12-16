// dcmnorm-wasm in the build without ES modules (scripts/build-package.mjs): its glue is in the same script, and the
// module, which a page opened from disk can't fetch, comes compiled: to the page from dcmnorm-wasm.js (load.js), to a
// worker in its first message. This file is in the page's script and in each worker's.
import * as glue from "../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

let give;
const compiled = new Promise((resolve) => {
  give = resolve;
});
let module = null;

export function useWasmModule(value) {
  module = value;
  give(value);
}

/** What loading the compiled module is elsewhere. */
export const compiledWasm = () => compiled;

/** What `await import(".../dcmnorm_wasm.js")` is elsewhere. */
export async function importWasm() {
  const ready = await compiled;
  return { ...glue, default: () => glue.default({ module_or_path: ready }) };
}

/** What `new Worker(new URL(...), { type: "module" })` is elsewhere; `name`: of dvClassic.workers. */
export function startWorker(name) {
  const { workers, urls } = dvClassic;
  urls[name] = urls[name] || URL.createObjectURL(new Blob([workers[name]], { type: "text/javascript" }));
  const worker = new Worker(urls[name], { name });
  worker.postMessage({ dvWasmModule: module });
  return worker;
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  const take = (event) => {
    if (!event.data || !event.data.dvWasmModule) return;
    event.stopImmediatePropagation();
    self.removeEventListener("message", take);
    useWasmModule(event.data.dvWasmModule);
  };
  self.addEventListener("message", take);
}
