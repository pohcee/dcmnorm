// What a reader sees of the viewer in `element`, for the conformance suite: read from the page, not from the viewer's state.

const visible = (el) => {
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && el.getClientRects().length > 0;
};
const textOf = (el) => (el && !el.hidden && visible(el) ? el.textContent.trim() : "");

export function viewerPage(element) {
  const pane = (n = 0) => element.querySelectorAll(".viewport-pane")[n] || null;
  // The element that pane n shows its image with, or null.
  const imageOf = (n) => {
    const at = pane(n);
    return (at && [...at.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].find((el) => visible(el) && (el.naturalWidth || (el.tagName === "CANVAS" && el.width)))) || null;
  };
  // `width` x `height` pixels of it from x, y on, drawn into `to`[0] x `to`[1] of them.
  const pixels = (shown, [x, y, width, height], to) => {
    const canvas = element.ownerDocument.createElement("canvas");
    [canvas.width, canvas.height] = to;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(shown, x, y, width, height, 0, 0, ...to);
    return ctx.getImageData(0, 0, ...to);
  };
  const sizeOf = (shown) => [shown.naturalWidth || shown.width, shown.naturalHeight || shown.height];
  // A mouse event at a place of the pane's image area ([0..1, 0..1]).
  const press = (type, n, [x, y]) => {
    const area = pane(n).querySelector(".viewport-area");
    const box = area.getBoundingClientRect();
    area.dispatchEvent(new MouseEvent(type, { clientX: box.x + box.width * x, clientY: box.y + box.height * y, button: 0, buttons: type === "mouseup" ? 0 : 1, bubbles: true, cancelable: true, view: window }));
  };
  return {
    pane,
    /** How many panes there are. */
    panes: () => element.querySelectorAll(".viewport-pane").length,
    /** The grey level (0 to 255) in the middle of pane n's image, or null while it shows none. */
    level(n = 0) {
      const shown = imageOf(n);
      if (!shown) return null;
      const [width, height] = sizeOf(shown);
      return pixels(shown, [(width >> 1) - 1, (height >> 1) - 1, 2, 2], [1, 1]).data[0];
    },
    /** Pane n's image as it is drawn, {width, height, data: RGBA}, or null while it shows none. */
    picture(n = 0) {
      const shown = imageOf(n);
      if (!shown) return null;
      const { width, height, data } = pixels(shown, [0, 0, ...sizeOf(shown)], sizeOf(shown));
      return { width, height, data };
    },
    /** What pane n shows is missing of its series: what its line waits for (its title, while images of the series are still
     * to come), else why images of it failed (beside the image, or the note in place of one that failed); "" when nothing
     * is. A pane says nothing of its study (the status row does). */
    missing(n = 0) {
      const of = pane(n);
      if (!of) return "";
      const line = of.querySelector(".pane-arrival");
      if (line && !line.hidden && visible(line)) return line.getAttribute("title") || "";
      const failure = of.querySelector(".hud-failure");
      const why = failure && !failure.hidden ? textOf(failure.querySelector(".hud-failure-text")) : "";
      const note = of.querySelector(".viewer-not-here");
      return why || (note && note.getAttribute("data-state") === "failed" ? textOf(note) : "");
    },
    /** What the status bar says is missing of the opened study. */
    studyMissing: () => textOf(element.querySelector("#arrival-status")),
    /** Why pane n shows no image: which one it waits for, or that it failed. */
    note: (n = 0) => textOf(pane(n) && pane(n).querySelector(".viewer-not-here")),
    /** The series of the series panel that have images, in order. */
    series: () => [...element.querySelectorAll(".thumb-item")],
    /** The rows of the list of findings and documents, in order, whether the list is open or not: [{ kind, name, open() }]. */
    objects: () => [...element.querySelectorAll(".ol-row")].map((row) => {
      const button = row.querySelector(".ol-open");
      return { kind: row.dataset.objectKind, name: button.dataset.olName, open: () => button.click() };
    }),
    /** The patient line. */
    patient: () => textOf(element.querySelector("#patient-info-meta")),
    /** The measurements that are drawn in pane n. */
    measurements: (n = 0) => [...((pane(n) && pane(n).querySelectorAll(".measure")) || [])].map((el) => el.getAttribute("data-id")),
    /** Draws a length in pane n as a reader does: the tool, then a drag from one place to another ([0..1, 0..1] of the pane). */
    measure(from, to, n = 0) {
      const tool = element.querySelector('[data-measure-tool="length"]');
      tool.click();
      press("mousedown", n, from);
      press("mousemove", n, to);
      press("mouseup", n, to);
      if (tool.getAttribute("aria-pressed") === "true") tool.click(); // the wheel and the next press are the pane's again
    },
    /** Opens the n-th series of the panel in the active pane. */
    open: (n) => element.querySelectorAll(".thumb-item .series-thumb-media")[n].click(),
    /** Turns the wheel over pane n by one notch: the next image (or the one before it). */
    scroll(n = 0, direction = 1) {
      const area = pane(n).querySelector(".viewport-area");
      const box = area.getBoundingClientRect();
      area.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 * direction, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true, cancelable: true }));
    },
  };
}
