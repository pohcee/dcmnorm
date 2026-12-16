// The workers of a page: module workers over decode-worker.js, and the registration's own over registration-worker.js, each with
// its own instance of dcmnorm-wasm, whose compiled module the page gives them (wasm-module.js).
import { REGISTRATION_WORKER, glueUrl, wasmFile } from "./wasm-module.js";

/**
 * Gives a worker that was just started what it needs (decode-worker.js serveWorker): the module, once the page has it,
 * and until then the word that it is on its way. The worker's terminate() ends its waiting. A page whose policy lets
 * only workers load or compile it leaves that to them; they say how far they are.
 */
export function initialised(worker, { wasmModuleUrl, wasmModule, onWasmProgress } = {}) {
  const init = { op: "init", ...(wasmModuleUrl ? { wasmModuleUrl } : {}) };
  const give = (more) => worker.postMessage({ ...init, ...more });
  if (wasmModule) {
    give({ wasmModule });
    return worker;
  }
  const waiting = new AbortController();
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    waiting.abort();
    terminate();
  };
  worker.postMessage({ op: "loading" });
  wasmFile(glueUrl(wasmModuleUrl), { onProgress: onWasmProgress, signal: waiting.signal }).then(
    (module) => give({ wasmModule: module }),
    ({ message, isSilent, isForbidden }) => {
      if (!isForbidden) return give({ error: { message, isSilent } });
      if (onWasmProgress)
        worker.addEventListener("message", ({ data }) => {
          if (data && data.alive && data.bytes) onWasmProgress(data.bytes);
        });
      return give({});
    },
  );
  return worker;
}

// terminate() doesn't end the request of a worker whose script hasn't come, and the browser lets nobody else ask for that
// address meanwhile (Chromium: for 20 s). After such a worker the next ones ask under another address.
let unanswered = 0;
function freeAddress(url) {
  if (unanswered) url.searchParams.set("again", unanswered);
  return url;
}

function countUnanswered(worker) {
  const asked = unanswered;
  let isAnswered = false;
  const answered = () => {
    isAnswered = true;
  };
  worker.addEventListener("message", answered, { once: true });
  worker.addEventListener("error", answered, { once: true });
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    if (!isAnswered && asked === unanswered) unanswered += 1; // once for all that asked under this address
    terminate();
  };
  return worker;
}

// The script loads registration-worker.js in the worker of that name, and decode-worker.js in any other.
const started = (opts, name) =>
  initialised(countUnanswered(new Worker(freeAddress(new URL("./worker-start.js", import.meta.url)), { type: "module", name })), opts);

/**
 * createDecodePool's createWorker; opts: {wasmModuleUrl?, wasmModule?} (the worker's dcmnorm-wasm),
 * onWasmProgress?(bytes of it that have arrived).
 */
export const moduleWorkerFactory = (opts = {}) => () => started(opts);

/** createRegistrar's createWorker (registration-jobs.js); opts as moduleWorkerFactory's. */
export const registrationWorkerFactory = (opts = {}) => () => started(opts, REGISTRATION_WORKER);
