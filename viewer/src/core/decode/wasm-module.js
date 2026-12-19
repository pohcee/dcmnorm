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

// A load that has been silent for this long isn't joined any more: who asks then begins another. Whoever waits keeps
// it, up to its limit. A line that moves brings something many times a second; what a needless second load costs is a
// download, and what joining a dead one costs is the rest of a minute and a failure.
const STALE_MS = 5000;

// address of the glue -> the load to join, or the module that's here: {module, heardAt (Infinity once the whole file is
// here), waiting: a Set of {onProgress}, null once the module is here or has failed, abort}
const files = new Map();

/** The address of a dcmnorm-wasm's glue script: `url`, or the viewer's own. Its module is the file beside it. */
export const glueUrl = (url) => new URL(url || DCMNORM_WASM_MODULE, import.meta.url).href;

/**
 * The compiled dcmnorm-wasm (a WebAssembly.Module) of the glue at `url`. onProgress(bytes): so many have arrived.
 * signal: whoever gave it doesn't wait any more; when nobody does, the load ends and is forgotten.
 * Rejects when it can't be loaded; `isForbidden` on the error: this page's content security policy doesn't let it.
 */
export function wasmFile(url = glueUrl(), { onProgress = null, signal = null } = {}) {
  let file = files.get(url);
  if (!file || (file.waiting && Date.now() - file.heardAt >= STALE_MS)) file = begin(url);
  const { module, waiting } = file;
  if (!waiting) return module;
  const one = { onProgress };
  waiting.add(one);
  const leave = () => {
    if (!waiting.delete(one) || waiting.size || !file.waiting) return;
    forget(url, file);
    file.abort.abort(new Error(`nobody waits for ${WHAT} any more`));
  };
  if (signal) signal.addEventListener("abort", leave, { once: true });
  return module;
}

const forget = (url, file) => files.get(url) === file && files.delete(url);

function begin(url) {
  const file = { module: null, heardAt: Date.now(), waiting: new Set(), abort: new AbortController() };
  files.set(url, file);
  file.module = fetchModule(new URL("dcmnorm_wasm_bg.wasm", url).href, file);
  const end = () => {
    file.waiting = null;
  };
  file.module.then(end, () => {
    end();
    forget(url, file);
  });
  return file;
}

async function fetchModule(url, file) {
  const { abort } = file;
  const watch = watchSilence({ onSilent: () => abort.abort(silentError(WHAT)) });
  const heard = () => {
    watch.heard();
    file.heardAt = Date.now();
  };
  const policy = watchPolicy(url);
  try {
    const response = await fetch(url, { signal: abort.signal, credentials: "same-origin" });
    if (!response.ok) throw new Error(`${WHAT} could not be loaded (${response.status})`);
    heard();
    const counted = count(response.clone(), (bytes) => {
      heard();
      const listeners = new Set([...(file.waiting || [])].map((one) => one.onProgress));
      for (const onProgress of listeners) if (onProgress) onProgress(bytes);
    });
    // What is left when all of it is here is work, not waiting.
    const isHere = () => {
      watch.stop();
      file.heardAt = Infinity;
    };
    counted.then(isHere, () => {});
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

// The name of the registration's worker (module-worker.js, worker-start.js). decode-worker.js runs its message loop in every other
// module worker; registration-worker.js, which uses decode-worker.js for its frames, only in this one.
export const REGISTRATION_WORKER = "registration-worker";
