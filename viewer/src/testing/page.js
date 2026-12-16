// What a reader sees of the viewer in `element`, for the conformance suite: read from the page, not from the viewer's state.

const visible = (el) => {
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && el.getClientRects().length > 0;
};
const textOf = (el) => (el && !el.hidden && visible(el) ? el.textContent.trim() : "");

export function viewerPage(element) {
  const pane = (n = 0) => element.querySelectorAll(".viewport-pane")[n] || null;
  return {
    pane,
    /** How many panes there are. */
    panes: () => element.querySelectorAll(".viewport-pane").length,
    /** The grey level (0 to 255) in the middle of pane n's image, or null while it shows none. */
    level(n = 0) {
      const at = pane(n);
      const shown = at && [...at.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].find((el) => visible(el) && (el.naturalWidth || (el.tagName === "CANVAS" && el.width)));
      if (!shown) return null;
      const width = shown.naturalWidth || shown.width;
      const height = shown.naturalHeight || shown.height;
      const one = element.ownerDocument.createElement("canvas");
      one.width = one.height = 1;
      const ctx = one.getContext("2d");
      ctx.drawImage(shown, (width >> 1) - 1, (height >> 1) - 1, 2, 2, 0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data[0];
    },
    /** What pane n says is missing of its study or series; "" when nothing is. */
    missing: (n = 0) => textOf(pane(n) && pane(n).querySelector(".hud-arrival")),
    /** What the status bar says is missing of the opened study. */
    studyMissing: () => textOf(element.querySelector("#arrival-status")),
    /** Why pane n shows no image: which one it waits for, or that it failed. */
    note: (n = 0) => textOf(pane(n) && pane(n).querySelector(".viewer-not-here")),
    /** The series of the series panel, in order. */
    series: () => [...element.querySelectorAll(".thumb-item")],
    /** The patient line. */
    patient: () => textOf(element.querySelector("#patient-info-meta")),
    /** The measurements that are drawn in pane n. */
    measurements: (n = 0) => [...((pane(n) && pane(n).querySelectorAll(".measure")) || [])].map((el) => el.getAttribute("data-id")),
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
