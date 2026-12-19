// The script of a decode worker, and of the registration's, which is the one with its name. It imports nothing before it
// runs, so it can say that it is there while the modules of decode-worker.js are on their way, each time that one has come:
// the page ends a worker that is silent for too long (decode-pool.js), not one whose files take long.
const say = (message) => self.postMessage(message);
say({ alive: true });
if (typeof PerformanceObserver === "function")
  new PerformanceObserver(() => say({ alive: true })).observe({ type: "resource" });

// What the page sends meanwhile. The module listens once it is loaded.
const held = [];
const hold = (event) => held.push(event.data);
self.addEventListener("message", hold);

const isRegistration = self.name === "registration-worker"; // wasm-module.js REGISTRATION_WORKER
(isRegistration ? import("./registration-worker.js") : import("./decode-worker.js")).then(
  () => {
    self.removeEventListener("message", hold);
    for (const data of held) self.dispatchEvent(new MessageEvent("message", { data }));
  },
  (error) => say({ id: 0, ok: false, error: { message: `its modules could not be loaded: ${error.message}` } }),
);
