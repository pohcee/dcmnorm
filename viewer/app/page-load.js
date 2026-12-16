// Says so when page.js, or a module it imports, doesn't load: then nothing of the viewer runs. page.js can't import
// them itself, with a catch: window.DcmnormViewer is there by the page's load event, which waits for static imports only.
// (The viewer's other scripts may come after that event: await start(), or mount() and load().) An async script of its
// own, which holds nothing up and has no import.
(() => {
  const PAUSE_MS = 500; // a change of network breaks whatever is on its way: asked for once more after this long
  // Only silence has a limit, each file that comes begins it again. In steps: after the computer slept only one is
  // lost.
  const LIMIT_MS = 60 * 1000;
  const STEPS = 10;
  const tag = document.querySelector('script[type="module"][src$="page.js"]');
  const isThere = () => Boolean(window.DcmnormViewer);

  function say(why, again) {
    const text = document.createElement("p");
    text.className = "page-failed";
    text.setAttribute("role", "alert");
    text.textContent = `The viewer could not be loaded: ${why}. Check the connection and try again, or reload the page.`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "page-again";
    button.textContent = "Try again";
    button.addEventListener("click", () => {
      button.disabled = true;
      again();
    });
    document.getElementById("viewer").replaceChildren(text, button);
  }

  // A file that never came is still being asked for, and a script asking again would wait for that request: a reload
  // ends it.
  let left = STEPS;
  const limit = () =>
    setTimeout(() => {
      left -= 1;
      if (isThere()) return;
      if (left > 0) timer = limit();
      else say(`its modules did not arrive in ${LIMIT_MS / 1000} s`, () => location.reload());
    }, LIMIT_MS / STEPS);

  let timer = limit();
  if (typeof PerformanceObserver === "function")
    new PerformanceObserver(() => {
      left = STEPS;
    }).observe({ type: "resource" });

  function load() {
    clearTimeout(timer);
    left = STEPS;
    timer = limit();
    const script = document.createElement("script");
    script.type = "module";
    script.src = tag.src;
    script.onerror = () => {
      clearTimeout(timer);
      say("its modules could not be loaded", load);
    };
    document.head.append(script);
  }

  // Every script of the page has run or failed by its load event.
  const check = () => {
    if (!isThere()) setTimeout(load, PAUSE_MS);
  };
  if (document.readyState === "complete") check();
  else window.addEventListener("load", check);
})();
