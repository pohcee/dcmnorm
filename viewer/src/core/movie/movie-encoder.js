// Movies encoded in the browser: one worker for each (movie-worker.js), ended with it. Registers globalThis.DVMovieEncoder for
// the viewer's Save Movie (src/viewer/movie-save.js):
//   create({width, height, frameRate, format, signal?}) -> Promise<{add(pixels), finish(), cancel()}>; an abort of `signal` ends
//     the worker also before it has answered
//     add(pixels: Uint8ClampedArray RGBA8, handed over) resolves when there is room for the next frame
//     finish() -> Promise<Uint8Array>; cancel() ends the worker, whatever it is doing

// Frames sent and not encoded yet: enough to keep the worker busy, few enough not to pile up.
const IN_FLIGHT = 2;

function moduleWorker() {
  return new Worker(new URL("./movie-worker.js", import.meta.url), { type: "module" });
}

function connect(worker) {
  const waiting = new Map();
  let failure = null;
  let seq = 0;
  const fail = (error) => {
    if (failure) return;
    failure = error;
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
    worker.terminate();
  };
  worker.addEventListener("message", ({ data }) => {
    const call = waiting.get(data.id);
    if (!call) return;
    waiting.delete(data.id);
    if (data.ok) call.resolve(data.result);
    else fail(new Error(data.error));
    if (!data.ok) call.reject(failure);
  });
  worker.addEventListener("error", (event) => fail(new Error((event && event.message) || "the movie encoder failed")));
  return {
    fail,
    call(op, msg = {}, transfer = []) {
      if (failure) return Promise.reject(failure);
      const id = ++seq;
      const promise = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
      worker.postMessage({ id, op, ...msg }, transfer);
      return promise;
    },
  };
}

export function createMovieEncoder({ createWorker = moduleWorker } = {}) {
  const cancelled = () => Object.assign(new Error("Save Movie was cancelled"), { code: "CANCELLED" });
  return Object.freeze({
    async create({ width, height, frameRate, format = "mp4", signal }) {
      const link = connect(createWorker());
      const stop = () => link.fail(cancelled());
      if (signal) signal.addEventListener("abort", stop);
      try {
        await link.call("open", { width, height, frameRate, format });
      } finally {
        if (signal) signal.removeEventListener("abort", stop);
      }
      const sent = [];
      return {
        async add(pixels) {
          const { buffer } = pixels;
          const done = link.call("frame", { pixels: buffer }, [buffer]);
          done.catch(() => {}); // reported by the next add() or finish()
          sent.push(done);
          if (sent.length >= IN_FLIGHT) await sent.shift();
        },
        async finish() {
          await Promise.all(sent);
          const { bytes } = await link.call("finish");
          link.fail(cancelled());
          return bytes;
        },
        cancel: stop,
      };
    },
  });
}

if (typeof globalThis !== "undefined" && !globalThis.DVMovieEncoder) globalThis.DVMovieEncoder = createMovieEncoder();
