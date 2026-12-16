// The one place the viewer's dcmnorm-wasm is named, from a file of this folder: a bump is this line (or `wasmModuleUrl`
// in a decode worker's init message).
//
// The module is a file of megabytes. The page loads it once, compiles it as it arrives and gives it to every worker
// (module-worker.js), so a page has one download of it, also where nothing may be stored. As long as it keeps arriving
// it may take any time. A failure isn't remembered: who asks next loads it again.
import { LOAD_FAILED } from "../../errors.js";
import { loadTwice, silentError, watchSilence } from "../waiting.js";

export const DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";
const WHAT = "dcmnorm-wasm";

const files = new Map(); // address of the glue -> {module, listeners: null once it's here}, loaded or on its way

/** The address of a dcmnorm-wasm's glue script: `url`, or the viewer's own. Its module is the file beside it. */
export const glueUrl = (url) => new URL(url || DCMNORM_WASM_MODULE, import.meta.url).href;

/**
 * The compiled dcmnorm-wasm (a WebAssembly.Module) of the glue at `url`. onProgress(bytes): so many have arrived.
 * Rejects when it can't be loaded; `isForbidden` on the error: this page's content security policy doesn't let it.
 */
export function wasmFile(url = glueUrl(), onProgress = null) {
  let file = files.get(url);
  if (!file) {
    file = { module: null, listeners: new Set() };
    files.set(url, file);
    file.module = fetchModule(new URL("dcmnorm_wasm_bg.wasm", url).href, file.listeners);
    const done = () => {
      file.listeners = null;
    };
    file.module.then(done, () => files.delete(url));
  }
  if (onProgress && file.listeners) file.listeners.add(onProgress);
  return file.module;
}

async function fetchModule(url, listeners) {
  const abort = new AbortController();
  const watch = watchSilence({ onSilent: () => abort.abort(silentError(WHAT)) });
  const policy = watchPolicy(url);
  try {
    const response = await fetch(url, { signal: abort.signal, credentials: "same-origin" });
    if (!response.ok) throw new Error(`${WHAT} could not be loaded (${response.status})`);
    watch.heard();
    const counted = count(response.clone(), (bytes) => {
      watch.heard();
      for (const listener of listeners) listener(bytes);
    });
    // What is left when all of it is here is work, not waiting.
    counted.then(watch.stop, () => {});
    return await compile(response);
  } catch (error) {
    if (abort.signal.aborted) throw abort.signal.reason;
    // The policy's event is a task of its own.
    if (policy) await new Promise((resolve) => setTimeout(resolve, 0));
    throw Object.assign(new Error(`${WHAT} could not be loaded: ${error.message}`, { cause: error }), {
      isForbidden: Boolean(policy && policy.isBroken),
    });
  } finally {
    watch.stop();
    if (policy) policy.stop();
  }
}

async function count(response, onBytes) {
  const reader = response.body.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    bytes += value.length;
    onBytes(bytes);
  }
}

// compileStreaming takes no other content type, which not every server gives.
function compile(response) {
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const asWasm = { headers: { "content-type": "application/wasm" } };
  return WebAssembly.compileStreaming(type === "application/wasm" ? response : new Response(response.body, asWasm));
}

// Whether the page's policy refuses the file or the compiling of it (it says so beside the error). Not in a worker.
function watchPolicy(url) {
  if (typeof document === "undefined") return null;
  const policy = { isBroken: false, stop: () => document.removeEventListener("securitypolicyviolation", onBroken) };
  const onBroken = ({ blockedURI }) => {
    if (blockedURI === url || blockedURI === "wasm-eval") policy.isBroken = true;
  };
  document.addEventListener("securitypolicyviolation", onBroken);
  return policy;
}

/** The glue's module; it has no limit of its own in a worker, where the page has one for the worker. */
export const importGlue = () => import(DCMNORM_WASM_MODULE);

// An import can't be ended. It is a small file.
function importInTime() {
  return new Promise((resolve, reject) => {
    const watch = watchSilence({ onSilent: () => reject(silentError(WHAT)) });
    importGlue().then(resolve, reject).finally(watch.stop);
  });
}

/**
 * The viewer's dcmnorm-wasm on this page, loaded (once: a module that is already initialised stays as it is). Rejects
 * with DV_LOAD_FAILED; the next call tries again.
 */
export async function loadWasmModule() {
  try {
    return await loadTwice(async () => {
      const glue = await importInTime();
      // Read only where it isn't initialised yet.
      const source = {
        get module_or_path() {
          return wasmFile();
        },
      };
      await glue.default(source);
      return glue;
    });
  } catch (error) {
    throw Object.assign(new Error(error.message, { cause: error }), { code: LOAD_FAILED });
  }
}
