// What extensions say on the screen: lines in the corners of a pane, and badges. Host text has a look of its own
// (app/css/viewer.css .dv-ext-*), so it isn't taken for the viewer's; it's as long and as many lines as there is room
// for, cut with a sign, and whole in the title. The viewer's own lines and marks neither move for it nor are covered.
const DV = (globalThis.DV = globalThis.DV || {});

export const CORNER = { tl: "top-left", tr: "top-right", bl: "bottom-left", br: "bottom-right" };
const MAX_TEXT = 200;
const MAX_LINES = 4; // in a corner, of all extensions together
const LINE = 15; // px, as .dv-ext-corner has it
const FRAME = 4; // px, above and below the lines together, with the gap to the viewer's own
const SHARE = 0.42; // of the pane's width, as the viewer's own lines: the middle and the other side stay free
const EDGE = 6;

// What of the viewer's can be on a pane, its corners too. What isn't shown has no size.
const MARKS = [
  ".viewport-hud",
  ".viewer-not-here",
  ".hud-patient",
  ".viewport-orientation-cube",
  ".fusion-colorbar",
  ".tile-label",
  ".slide-hud-lines",
  ".slide-scalebar",
  ".slide-inset",
  ".viewer-kos-caption",
  ".viewer-video-note",
  ".viewer-data-missing",
].join(", ");

const panes = new WeakMap(); // .viewport-area -> { said, observer, marks, close }

/** `text` of at most `max` characters, the last one a "…" when there were more. Never half of one. */
export function cut(text, max = MAX_TEXT) {
  if (text.length <= max) return text;
  const segmenter = Intl.Segmenter && new Intl.Segmenter();
  let out = "";
  let n = 0;
  for (const part of segmenter ? segmenter.segment(text) : text) {
    if (++n === max) return `${out.trimEnd()}…`;
    const character = segmenter ? part.segment : part;
    if (out.length + character.length > max * 8) return `${out.trimEnd()}…`; // marks without end on one letter
    out += character;
  }
  return out;
}

export function make(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// Whole on hover, where it isn't whole on the screen. Only then does the text take the pointer.
function explain(el, whole, shortened) {
  el.classList.toggle("dv-ext-cut", shortened);
  el.title = shortened ? cut(whole, 2000) : "";
}

/** The badges of a series or a study: `texts` in `parent`, before `before`. Touched only when they change. */
export function setBadges(parent, texts, before = null) {
  const said = texts.filter(Boolean);
  const box = [...parent.children].find((el) => el.classList.contains("dv-ext-badges"));
  if (!said.length) return void (box && box.remove());
  const whole = said.join("\n");
  if (box && box.dataset.said === whole) return;
  if (box) box.remove();
  const made = make(parent.ownerDocument, "div", "dv-ext-badges");
  made.dataset.said = whole;
  made.append(...said.map((text) => make(parent.ownerDocument, "span", "dv-ext-badge", cut(text))));
  parent.insertBefore(made, before);
  explain(made, whole, made.scrollWidth > made.clientWidth || said.some((text) => cut(text) !== text));
}

// How many lines there is room for in a corner: from the viewer's own lines there to the middle of the pane or the
// next of its marks.
function room(area, corner, id, width) {
  const pane = DV.ownRect(area);
  const own = DV.ownRect(corner);
  const down = id[0] === "t";
  const [from, to] = id[1] === "l" ? [pane.left, pane.left + EDGE + width] : [pane.right - EDGE - width, pane.right];
  const start = down ? own.bottom : own.top;
  let end = (pane.top + pane.bottom) / 2;
  for (const mark of area.querySelectorAll(MARKS)) {
    if (mark === corner) continue;
    const { left, right, top, bottom, width: w, height: h } = DV.ownRect(mark);
    if (!w || !h || right <= from || left >= to) continue;
    if (down && bottom > start) end = Math.min(end, top);
    else if (!down && top < start) end = Math.max(end, bottom);
  }
  return Math.max(0, Math.min(MAX_LINES, Math.floor(((down ? end - start : start - end) - FRAME) / LINE)));
}

// A mark that comes, goes or grows does so in its size, which the observer tells before the frame is drawn.
function watchMarks(area) {
  const { observer, marks } = panes.get(area);
  const there = new Set(area.querySelectorAll(MARKS));
  for (const mark of marks) if (!there.has(mark)) (observer.unobserve(mark), marks.delete(mark));
  for (const mark of there) if (!marks.has(mark)) (observer.observe(mark), marks.add(mark));
}

function draw(area) {
  const { said } = panes.get(area);
  const doc = area.ownerDocument;
  const width = Math.floor(area.clientWidth * SHARE) - EDGE;
  for (const [id, name] of Object.entries(CORNER)) {
    const corner = area.querySelector(`.viewport-hud-${name}`);
    const { badges = [], lines = [] } = said[id] || {};
    const rows = [...(badges.length ? [badges] : []), ...lines.flatMap((text) => text.split(/\r\n|\r|\n/))];
    const count = rows.length && width > 0 ? Math.min(rows.length, room(area, corner, id, width)) : 0;
    const before = corner.querySelector(":scope > .dv-ext-corner");
    const key = JSON.stringify([width, count, rows]);
    if (count && before && before.dataset.said === key) continue;
    if (before) before.remove();
    if (!count) continue;
    const box = make(doc, "div", "dv-ext-corner");
    box.dataset.said = key;
    box.style.maxWidth = `${width}px`;
    const more = count < rows.length;
    let shortened = more;
    rows.slice(0, count).forEach((row, i) => {
      const isBadges = Array.isArray(row);
      const el = box.appendChild(make(doc, "div", isBadges ? "dv-ext-badges" : "dv-ext-line"));
      const sign = more && i === count - 1 ? " …" : "";
      if (isBadges) {
        el.append(...row.map((text) => make(doc, "span", "dv-ext-badge", cut(text))), sign);
        shortened = shortened || row.some((text) => cut(text) !== text);
      } else {
        el.textContent = cut(row) + sign;
        shortened = shortened || cut(row) !== row;
      }
    });
    corner.append(box);
    shortened = shortened || [...box.children].some((el) => el.scrollWidth > el.clientWidth);
    explain(box, rows.map((row) => (Array.isArray(row) ? row.join(" · ") : row)).join("\n"), shortened);
  }
}

/** `said`: { tl: { badges: [text], lines: [text] }, ... } of the pane with this .viewport-area. */
export function setCorners(area, said) {
  let pane = panes.get(area);
  if (!Object.values(said).some(({ badges = [], lines = [] }) => badges.length || lines.length)) {
    if (!pane) return;
    pane.close();
    panes.delete(area);
    clearCorners(area);
    return;
  }
  if (!pane) {
    const { ResizeObserver, MutationObserver } = area.ownerDocument.defaultView;
    // The viewer's own lines and marks come and go, and panes change their size.
    const observer = new ResizeObserver(() => panes.has(area) && draw(area));
    // The colour bar and the numbers of the tiles are made when they are needed.
    const made = new MutationObserver(() => {
      if (!panes.has(area)) return;
      watchMarks(area);
      draw(area);
    });
    const close = () => [observer, made].forEach((one) => one.disconnect());
    pane = { said, observer, marks: new Set(), close };
    panes.set(area, pane);
    observer.observe(area);
    for (const parent of [area, area.querySelector(".tile-labels")]) made.observe(parent, { childList: true });
    watchMarks(area);
  }
  pane.said = said;
  draw(area);
}

/** Off the screen at once; the next setCorners says what comes. */
export function clearCorners(area) {
  const pane = panes.get(area);
  if (pane) pane.said = {};
  for (const el of area.querySelectorAll(".dv-ext-corner")) el.remove();
}
