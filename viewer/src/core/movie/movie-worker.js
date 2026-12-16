// Encodes one movie (movie-encoder.js starts it): a module worker with its own dcmnorm-wasm, so that neither the page nor the
// decode workers wait for it. {id, op, ...} -> {id, ok, result | error}:
//   open    {width, height, frameRate, format}     -> {}
//   frame   {pixels: ArrayBuffer (RGBA8)}          -> {}
//   finish  {}                                     -> {bytes} (transferred)

import { openMovie } from "./movie-writer.js";

// The same module as the decode workers' (decode-worker.js, which is not imported: it would answer this worker's messages).
const DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

/** The worker's logic over a loaded dcmnorm-wasm: {handle(op, msg) -> {result, transfer?}}. */
export function createMovieHandler(wasm) {
  let movie = null;
  const ops = {
    open(msg) {
      movie = openMovie(wasm, msg);
      return { result: {} };
    },
    frame(msg) {
      movie.add(new Uint8ClampedArray(msg.pixels));
      return { result: {} };
    },
    finish() {
      const bytes = movie.finish();
      movie = null;
      return { result: { bytes }, transfer: bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : [] };
    },
  };
  return { handle: (op, msg) => ops[op](msg) };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  const ready = (async () => {
    const wasm = await import(new URL(DCMNORM_WASM_MODULE, import.meta.url).href);
    await wasm.default();
    return createMovieHandler(wasm);
  })();
  ready.catch(() => {});
  self.addEventListener("message", async (event) => {
    const { id, op, ...msg } = event.data || {};
    try {
      const { result, transfer } = (await ready).handle(op, msg);
      self.postMessage({ id, ok: true, result }, transfer || []);
    } catch (error) {
      self.postMessage({ id, ok: false, error: String((error && error.message) || error) });
    }
  });
}
