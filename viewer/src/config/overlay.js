// The text on a pane as the rules say (src/overlay-rules/): what the pane shows, for `resolve`, and its corners drawn. A pane that only the
// viewer's own rules are for stays as its markup is; of the others the parts that a rule places are moved, each with a mark
// where it belongs, to go back to. Everything is written as text, never as markup.
import { rolesOf } from "../overlay-rules/roles.js";
import { VALUES } from "../overlay-rules/defaults.js";
import { resolve } from "../overlay-rules/resolve.js";

const DV = (globalThis.DV = globalThis.DV || {});
export const OFF = "data-dv-off"; // as in apply.js

export const CORNER = { tl: "top-left", tr: "top-right", bl: "bottom-left", br: "bottom-right" };
// The parts of a pane that a value is. The first level only: what they hold is their own code's.
const PARTS = {
  series: [".hud-title"],
  image: [".hud-subtitle"],
  link: [".hud-link"],
  study: [".hud-study-date", ".hud-prior"],
  notes: [".hud-patient", ".hud-failure", ".hud-display-note", ".hud-registration", ".hud-fusion", ".hud-cad"],
  window: [".hud-windowlevel"],
  zoom: [".hud-zoom"],
  lossy: [".hud-lossy"],
  magnification: [".slide-hud-mag-row"],
  slide: ['[data-hud-menu="slideTray"]'],
  level: ['[data-hud-menu="slideLevel"]'],
  focalPlane: ['[data-hud-menu="slideFocal"]'],
  opticalPath: ['[data-hud-menu="slidePath"]'],
  count: ['[data-hud-menu="slideCount"]'],
};
// What goes when nothing places the value, where that isn't the whole part: "Lossy" stays beside a magnification that is off.
const HIDDEN = { magnification: [".slide-mag", ".slide-objective"] };

// ---- what a pane shows ----

function viewOf(controller) {
  if (controller._slideOwnsPane()) return "slide";
  if (controller.mprController && controller.mprController.active) return controller.mprController.currentView === "3d" ? "3d" : "plane";
  if (controller.tileMode && controller.tileMode.active) return "tiles";
  return controller.isImageSelectionActive() ? "stack" : "document";
}

// -> { headers, frame }, as `resolve` takes them.
const all = new WeakMap(); // a series' list of images -> their headers, for as long as the study's metadata is the same
function headersOf(controller, view) {
  const one = controller.getSelectedInstanceMetadata();
  const frame = controller.selectedFrameIndex || 0;
  if (view !== "plane" && view !== "3d" && view !== "tiles") return { headers: one ? [one] : [], frame };
  const images = DV.getSeriesImageInstances(controller.selectedSeries);
  const headerOf = (image) => image && controller.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID);
  if (view === "tiles") {
    const tiles = controller.tileMode;
    const [rows, columns] = globalThis.DVTileGrid.GRIDS[tiles.grid] || [1, 1];
    const shown = Array.from({ length: rows * columns }, (_, i) => tiles.cellPosition(i)).filter(Boolean);
    // Two frames of one image may say different things.
    const cells = shown.map((cell) => ({ header: headerOf(images[cell.imageIndex]), frame: cell.frameIndex || 0 })).filter(({ header }) => header);
    return { headers: cells.map(({ header }) => header), frame: cells.map((cell) => cell.frame) };
  }
  const { metadata } = controller.studyEntry;
  const held = all.get(controller.selectedSeries);
  if (held && held.metadata === metadata && held.count === images.length) return { headers: held.headers, frame };
  const headers = images.map(headerOf).filter(Boolean);
  all.set(controller.selectedSeries, { metadata, count: images.length, headers });
  return { headers, frame };
}

/** What `resolve` needs of a pane; null when it shows no study. studies: { open, others, settled, marks } (apply.js). */
export function imageOf(controller, studies, texts = {}) {
  if (!controller || !controller.studyEntry || !controller.selectedSeries) return null;
  const view = viewOf(controller);
  const { open, others, settled, marks } = studies;
  const study = DV.studySummary(controller.studyEntry);
  const role = rolesOf(DV.hangingRules)(open, study, others, { settled, marks });
  return { ...headersOf(controller, view), view, study: role, values: texts };
}

/** Changes when a pane may need other text. Asked at every move of a view: it reads no header. */
export function placeKey(controller) {
  if (!controller || !controller.selectedSeries) return "";
  const image = controller.isImageSelectionActive() ? controller.getSelectedImageInstance() : controller.shownDocument();
  const view = viewOf(controller);
  const cell = view === "tiles" ? controller.tileMode.cellPosition(0) : null;
  const slide = view === "slide" && controller._openSlideViewport();
  const at = slide && slide.shownLevel ? slide.shownLevel.sop : image ? image.sopInstanceUID : "";
  return [controller.selectedSeries.seriesInstanceUID, view, at, controller.selectedFrameIndex, cell ? `${controller.tileMode.grid} ${cell.imageIndex} ${cell.frameIndex}` : ""].join(" ");
}

// ---- the corners ----

const homes = new WeakMap(); // a part that a line has -> the mark where it belongs
function take(el) {
  if (homes.has(el)) return el;
  const mark = el.ownerDocument.createComment("");
  el.replaceWith(mark);
  homes.set(el, mark);
  return el;
}
function giveBack(el) {
  const mark = homes.get(el);
  if (!mark) return;
  homes.delete(el);
  mark.replaceWith(el);
}

const partsOf = (pane, id) => PARTS[id].map((selector) => pane.querySelector(selector)).filter(Boolean);
// Where a corner's lines go: on a slide the top right is the slide's own list.
const boxOf = (pane, id, view) => pane.querySelector(id === "tr" && view === "slide" ? ".slide-hud-lines" : `.viewport-hud-${CORNER[id]}`);
const LINES = ":scope > .hud-line";
const LONG = 24; // characters: a text that may be cut has its whole in the title

function clear(pane) {
  for (const id of Object.keys(PARTS)) partsOf(pane, id).forEach(giveBack);
  for (const line of pane.querySelectorAll(".hud-line")) line.remove();
  for (const box of pane.querySelectorAll("[data-dv-lines]")) box.removeAttribute("data-dv-lines");
}

function makeLine(pane, values) {
  const doc = pane.ownerDocument;
  const line = doc.createElement("div");
  line.className = "hud-line";
  line.toggleAttribute("data-fixed", values.every((value) => value.text !== undefined));
  for (const value of values) {
    const el = line.appendChild(doc.createElement("span"));
    if (value.own) {
      el.className = "hud-own";
      el.dataset.own = value.value;
      if (value.before) el.dataset.before = value.before;
      if (value.after) el.dataset.after = value.after;
      el.append(...partsOf(pane, value.value).map(take));
    } else {
      el.className = "hud-field";
      el.dir = "auto";
      el.dataset.field = value.value || (value.text === undefined ? "tag" : "text");
      // The value by itself: the words around it can't turn its direction.
      if (value.before || value.after) el.append(value.before || "", doc.createElement("bdi"), value.after || "");
    }
  }
  return line;
}

const textOf = ({ before = "", shown, after = "" }) => `${before}${shown}${after}`;

/**
 * Draws what `resolve` gave (`corners`) into a pane; null: as the markup is. A corner is made anew only when it has other values: a
 * new text is written into what is there, so that a value with the keyboard keeps it.
 */
export function paintCorners(pane, corners, view) {
  const custom = corners ? Object.keys(CORNER).filter((id) => corners[id].scope !== "builtin") : [];
  const shape = custom.map((id) => [id, corners[id].lines.map((line) => line.map(({ value, tag, text, own, before, after }) => [value || (tag ? "tag" : ["text", text]), !!own, before, after]))]);
  const key = custom.length ? JSON.stringify([view === "slide", shape]) : "";
  if ((pane.dataset.dvOverlay || "") !== key) {
    clear(pane);
    if (key) pane.dataset.dvOverlay = key;
    else delete pane.dataset.dvOverlay;
    // The viewer's own corners too: a value of theirs may have gone to another one.
    if (key) for (const name of Object.values(CORNER)) pane.querySelector(`.viewport-hud-${name}`).setAttribute("data-dv-lines", "");
    for (const id of custom) {
      boxOf(pane, id, view).prepend(...corners[id].lines.map((line) => makeLine(pane, line)));
    }
    const placed = new Set(corners && custom.length ? Object.values(corners).flatMap(({ lines }) => lines.flat().map(({ value }) => value)) : Object.keys(PARTS));
    for (const id of Object.keys(PARTS)) {
      const isOff = !placed.has(id) && !VALUES[id].stays && (!VALUES[id].slide || view === "slide");
      const parts = HIDDEN[id] ? HIDDEN[id].map((selector) => pane.querySelector(selector)).filter(Boolean) : partsOf(pane, id);
      for (const el of parts) el.toggleAttribute(OFF, isOff);
    }
  }
  for (const id of custom) {
    const lines = boxOf(pane, id, view).querySelectorAll(LINES);
    corners[id].lines.forEach((values, i) => values.forEach((value, n) => {
      if (value.own) return;
      const el = lines[i].children[n];
      const text = textOf(value);
      if (el.textContent === text) return;
      (el.querySelector("bdi") || el).textContent = value.shown;
      if (text.length > LONG) el.title = text;
      else el.removeAttribute("title");
    }));
  }
  fitLines(pane);
}

// ---- a low pane ----

const LINE_PX = 15; // .viewport-hud's line
const heights = new WeakMap(); // pane -> the height of its image area
const hasWords = (pane, line) =>
  line.hasAttribute("data-fixed") ||
  [...line.children].some((el) => (el.dataset.own ? partText(pane, el.dataset.own) !== "" : el.dataset.field !== "text" && el.textContent !== ""));

/**
 * Where a corner has more lines than half of the pane has room for, the last ones of plain text go. What the viewer has to say (which study
 * it is, its date, what is missing, "Lossy") always stays. `height`: of the pane's image area, when it is another one now.
 */
export function fitLines(pane, height) {
  if (height) heights.set(pane, height);
  const has = heights.get(pane);
  if (!has || !pane.dataset.dvOverlay) return;
  const most = Math.max(1, Math.floor(has / 2 / LINE_PX));
  for (const box of pane.querySelectorAll(".viewport-hud, .slide-hud-lines")) {
    const lines = [...box.querySelectorAll(LINES)];
    let over = lines.filter((line) => hasWords(pane, line)).length - most;
    for (const line of lines.reverse()) {
      const goes = over > 0 && hasWords(pane, line) && !line.querySelector(':scope > .hud-own, :scope > [data-field="studyDate"]');
      if (goes) over -= 1;
      line.toggleAttribute("data-cut", goes);
    }
  }
}

/** What a part of the pane says now, for the editor's picture of it; "" for nothing. */
export const partText = (pane, id) =>
  partsOf(pane, id)
    .filter((el) => !el.matches(`.hidden, [hidden], [${OFF}]`))
    .map((el) => el.textContent.trim())
    .filter(Boolean)
    .join(" ");

export { resolve };
