// A session's view of its StudySource (study-source.js): the same object to its callers, and after release() nothing of
// it reaches them any more. A promise it gave stays pending for good, and the listeners given to it are not called, so
// no code that waits for an answer goes on in a page whose viewer is closed, or in the next session's. What waits is
// dropped with its promise.
//   sessionSource(source) -> { source, release() }
(function (DV) {
  function sessionSource(target) {
    let live = true;
    const methods = new Map(); // the source's function -> the one given out
    const whileLive =
      (fn) =>
      (...args) =>
        live ? fn(...args) : undefined;

    function answer(value) {
      if (!value || typeof value.then !== "function") return value;
      const waiting = new Promise((resolve, reject) => value.then(whileLive(resolve), whileLive(reject)));
      return Object.assign(waiting, value); // requestId
    }

    function methodOf(name, fn) {
      if (methods.has(fn)) return methods.get(fn);
      const listens = name === "on" || name === "onRequestComplete";
      const method = (...args) =>
        answer(fn.apply(target, listens ? args.map((a) => (typeof a === "function" ? whileLive(a) : a)) : args));
      methods.set(fn, method);
      return method;
    }

    // Over an object of its own, not the source: what a proxy gives for a property of a frozen object must be that very
    // value, and here it is another function.
    const source = new Proxy(Object.create(Object.getPrototypeOf(target)), {
      get(_, name) {
        const value = target[name];
        return typeof value === "function" && name !== "constructor" ? methodOf(name, value) : value;
      },
      has: (_, name) => name in target,
      set(_, name, value) {
        target[name] = value;
        return true;
      },
    });
    return {
      source,
      release: () => {
        live = false;
      },
    };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { sessionSource };

  // What other files use.
  Object.assign(DV, { sessionSource });
})((globalThis.DV = globalThis.DV || {}));
