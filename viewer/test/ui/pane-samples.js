// What a reader sees of each pane while a study loads (docs/viewer-host-contract.md section 8.1), frame by frame in every
// window of the test's context, for the specs that hold the viewer to it:
//   samplePanes(context)          before the first page: every frame (and every 50 ms, for a window in the background) of
//                                 every window is noted. -> the samples, each { t, window: "host" | "<screen>", status,
//                                 panes: [{ words, image, line }] } in the panes' order on the page
//   paneChurn(samples, options)   what the samples of one window show against the rules; [] when they keep to them
//   lineAfter(rate)               when a pane's line is whole, at a CPU `rate` times slower
//   LOUD                          what no pane says while its study loads normally
//
// A pane's `words`: the text that can be seen in it. `image`: it shows an image. `line`: how much of the thin line at its foot
// can be seen (0 to 1). `status`: the status row's text (the study's state and the status text).

// Anything that tells, in a pane, how far its study or series has come, or that it waits for something.
const LOUD = /incomplete|has not arrived|not arrived yet|Looking for prior|prior study|so far|Loading|Waiting for|Nothing to show here|Drag a series here|\d+ of \d+ (images|frames)/i;

async function samplePanes(context) {
  const samples = [];
  await context.exposeBinding("__paneSample", (source, sample) => samples.push(sample));
  await context.addInitScript(() => {
    const seen = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length > 0;
    const wordsIn = (root) => {
      const words = [];
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const text = node.textContent.trim();
        if (text && seen(node.parentElement) && !node.parentElement.closest(".sr-only")) words.push(text);
      }
      return words.join(" | ");
    };
    // The line: the veil's (the area's ::after) or the one of a series that is still coming (.pane-arrival).
    const lineOf = (pane) => {
      const area = pane.querySelector(".viewport-area");
      const veil = area && seen(area) ? Number(getComputedStyle(area, "::after").opacity) || 0 : 0;
      const own = pane.querySelector(".pane-arrival");
      const filling = own && seen(own) ? Number(getComputedStyle(own).opacity) || 0 : 0;
      return Math.max(veil, filling);
    };
    const look = () => {
      const root = document.querySelector(".dv-viewer");
      if (!root || !seen(root)) return null;
      const panes = [...document.querySelectorAll(".viewport-pane")].filter(seen).map((pane) => ({
        words: wordsIn(pane),
        image: [...pane.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].some(seen),
        line: lineOf(pane),
      }));
      const status = [...document.querySelectorAll("#arrival-status, .status-text")].filter(seen).map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
      return { panes, status };
    };
    const name = () => (window.name || "host").replace("screen-", "");
    const note = () => {
      const now = look();
      if (now && window.__paneSample) window.__paneSample({ t: performance.timeOrigin + performance.now(), window: name(), ...now });
    };
    const frame = () => {
      note();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setInterval(note, 50);
  });
  return samples;
}

// The rules, over the samples of one window up to `until` (a time; all of them without it):
//  - no pane says anything of LOUD, at any time;
//  - each pane that comes to show an image has its line (> 0.9) from `lineFrom` ms after the panes of the last layout are
//    there (or from when it is whole, if sooner) until that image: it comes, and once there it doesn't go;
//  - a pane that shows no image at the end (empty) has no line then;
//  - from the first image on the status row says one thing at most while the study comes (and then nothing): it changes
//    at most once, when the study is complete.
function paneChurn(samples, { window = "host", until = Infinity, lineFrom = lineAfter(), lines = true, empty = [] } = {}) {
  const of = samples.filter((s) => s.window === window && s.t <= until).sort((a, b) => a.t - b.t);
  if (!of.length) return [`nothing was seen in ${window}`];
  const out = [];
  for (const s of of) {
    s.panes.forEach((pane, i) => {
      const said = LOUD.exec(pane.words);
      if (said) out.push(`pane ${i} said "${said[0]}": ${pane.words.slice(0, 160)}`);
    });
  }
  const laidOut = of.find((s) => s.panes.length > 0);
  if (lines && laidOut) {
    const count = Math.max(...of.map((s) => s.panes.length));
    for (let i = 0; i < count; i += 1) {
      const first = of.find((s) => s.panes[i] && s.panes[i].image);
      if (!first) continue;
      // From lineFrom after the pane is there (a layout of more panes comes with new ones), or from when it is whole if that
      // is sooner: once there it stays until the image.
      const from = of.find((s) => s.panes.length === count && s.panes[i]).t;
      const whole = of.find((s) => s.panes[i] && s.t >= from && s.panes[i].line > 0.9);
      const since = Math.min(from + lineFrom, whole ? whole.t : Infinity);
      const waited = of.filter((s) => s.panes[i] && s.t >= since && s.t < first.t);
      const dark = waited.filter((s) => s.panes[i].line <= 0.9);
      if (dark.length) out.push(`pane ${i} had no line at ${dark.slice(0, 5).map((s) => Math.round(s.t - laidOut.t)).join(", ")} ms before its image at ${Math.round(first.t - laidOut.t)} ms`);
    }
  }
  const last = of.at(-1);
  for (const i of empty) if (last.panes[i] && last.panes[i].line > 0) out.push(`the empty pane ${i} had a line at the end`);
  const fromImage = of.findIndex((s) => s.panes.some((p) => p.image));
  if (fromImage >= 0) {
    const said = [];
    for (const s of of.slice(fromImage)) if (said.at(-1) !== s.status) said.push(s.status);
    const told = said.filter(Boolean);
    if (new Set(told).size > 1 || (told.length && said.indexOf(told[0]) !== said.lastIndexOf(told[0]))) out.push(`the status row said ${said.map((t) => `"${t}"`).join(", then ")}`);
  }
  return [...new Set(out)];
}

// How long after a pane is there its line is whole (400 ms until it begins, 300 ms to come, from the first frame that is drawn
// of it, and a busy machine draws that one late), at a CPU `rate` times slower (and DV_UITEST_CPU_THROTTLE's): a slower
// CPU draws the line's first frames later.
const lineAfter = (rate = 1) => 1000 * Math.min(2, Math.max(rate, Number(process.env.DV_UITEST_CPU_THROTTLE) || 1));

// The samples, short, for a message.
const shortly = (samples, window = "host") => {
  const of = samples.filter((s) => s.window === window);
  const t0 = of.length ? of[0].t : 0;
  return JSON.stringify(of.map((s) => [Math.round(s.t - t0), s.status, ...s.panes.map((p) => `${p.image ? "I" : "-"}${p.line > 0.9 ? "L" : p.line > 0 ? "l" : "."}${p.words ? `:${p.words.slice(0, 60)}` : ""}`)]));
};

module.exports = { samplePanes, paneChurn, shortly, lineAfter, LOUD };
