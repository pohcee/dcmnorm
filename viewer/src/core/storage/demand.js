// What the viewer tells the host it is waiting for (docs/viewer-host-contract.md section 4), from what the panes show. Pure
// but for one timer. Each list replaces the one before it, and what is said first is needed first:
//
//   interactive   what is on the screens: the image of each pane (every cell of a tiled one), or the whole series of one that
//                 shows a volume or a slide, and both series of one that fuses two; the active pane's first
//   visible       what the reader comes to next when he goes on scrolling, pane by pane in turn, and then the rest of the
//                 series that are shown
//   thumbnail     the pictures of the series list
//   next          the series that is likely shown next
// A series that a run needs whole (a registration waits for it: `whole`) is said as visible, after the panes' series.
//
// Only what isn't here, nothing twice, and never the rest of the study: the host fetches that by itself. What the host has all
// of and the viewer has yet to read is left out of what the host is told; it is the order of the viewer's own reads.

const EVERY_MS = 100;
const AHEAD = 12; // images the way the reader went last,
const BEHIND = 4; // and the other way

// The steps of a reader who goes on from `position` ({image, frame}) through `images` ([{sop, frames}]), at most `most`.
function* steps(images, { image, frame }, direction, most) {
  for (let n = 0; n < most; n += 1) {
    frame += direction;
    if (frame < 0 || frame >= images[image].frames) {
      image += direction;
      if (image < 0 || image >= images.length) return;
      frame = direction > 0 ? 0 : images[image].frames - 1;
    }
    yield { image, frame };
  }
}

// The items of some positions, in their order: those of one object as one, with the range of its frames.
function itemsOf(studyUid, images, positions, priority) {
  const bySop = new Map();
  for (const { image, frame } of positions) {
    const { sop, frames } = images[image];
    const range = bySop.get(sop);
    if (!range) bySop.set(sop, { many: frames > 1, from: frame, to: frame });
    else Object.assign(range, { from: Math.min(range.from, frame), to: Math.max(range.to, frame) });
  }
  return [...bySop].map(([sop, { many, from, to }]) => ({ studyUid, sop, ...(many ? { frames: [from, to - from + 1] } : {}), priority }));
}

const before = (a, b) => a.image < b.image || (a.image === b.image && a.frame < b.frame);

/**
 * view -> DemandItems, each with its `studyUid`:
 *   panes     [{studyUid, series, images: [{sop, frames}] (in the order they are scrolled through), shown: [{image, frame}]
 *             (what is on the screen, in that order; none: the whole series is needed), direction? (-1 | 1: the way the reader
 *             went last), fused? ([{studyUid, series}]: needed whole, beside what is shown)}], the active one first
 *   pictures  [{studyUid, sop, frame, frames}]
 *   next      {studyUid, series} | null
 *   whole     [{studyUid, series}]: needed whole by what waits for them besides the panes (a registration)
 * here: {image(studyUid, sop, frame) -> boolean, series(studyUid, series) -> boolean}.
 */
export function demandOf({ panes, pictures = [], next = null, whole = [] }, here) {
  const items = [];
  const said = new Set();
  const add = (item) => {
    const key = `${item.studyUid}/${item.sop || item.series}`;
    // Of an object that is named already only other frames are news.
    const frames = item.frames ? Array.from({ length: item.frames[1] }, (_, i) => `${key}:${item.frames[0] + i}`) : [key];
    if (frames.every((name) => said.has(name))) return;
    frames.forEach((name) => said.add(name));
    items.push(item);
  };
  const addSeries = ({ studyUid, series }, priority) => here.series(studyUid, series) || add({ studyUid, series, priority });

  for (const pane of panes) {
    const { studyUid, images, shown } = pane;
    if (!shown.length) addSeries(pane, "interactive");
    else itemsOf(studyUid, images, shown.filter(({ image, frame }) => !here.image(studyUid, images[image].sop, frame)), "interactive").forEach(add);
    for (const series of pane.fused || []) addSeries(series, "interactive");
  }

  const coming = panes.filter(({ shown, studyUid, series }) => shown.length && !here.series(studyUid, series)).map(({ studyUid, images, shown, direction = 1 }) => {
    const first = shown.reduce((a, b) => (before(b, a) ? b : a));
    const last = shown.reduce((a, b) => (before(a, b) ? b : a));
    const ahead = [...steps(images, direction > 0 ? last : first, direction, AHEAD)];
    const behind = [...steps(images, direction > 0 ? first : last, -direction, BEHIND)];
    return itemsOf(studyUid, images, [...ahead, ...behind].filter(({ image, frame }) => !here.image(studyUid, images[image].sop, frame)), "visible");
  });
  for (let i = 0; coming.some((list) => i < list.length); i += 1) for (const list of coming) if (i < list.length) add(list[i]);
  for (const pane of panes) addSeries(pane, "visible");
  for (const series of whole) addSeries(series, "visible");

  for (const { studyUid, sop, frame, frames } of pictures) if (!here.image(studyUid, sop, frame)) add({ studyUid, sop, ...(frames > 1 ? { frames: [frame, 1] } : {}), priority: "thumbnail" });
  if (next) addSeries(next, "next");
  return items;
}

/**
 * Says it: at most every EVERY_MS, to each study what is its own, and nothing that was said last. opts: here (above),
 * order(studyUid, items) -> the items that the host is to bring (each time; null: there is no such study to be told),
 * send(studyUid, items): these, when they are others than the last ones, studies() -> the studies that are asked (order) every
 * time, also when the view names nothing of them (a host that brings ranges: what the requests wait for is added there).
 */
export class Demand {
  constructor({ here, order = (studyUid, items) => items, send, studies = () => [] }) {
    Object.assign(this, { here, order, send, studies });
    this._said = new Map(); // study uid -> the last list, as a text
    this._timer = null;
    this._at = -Infinity;
    this._view = null;
    this.closed = false;
  }

  /** view() -> demandOf's, called when it is time to say it: the latest one counts. */
  want(view) {
    this._view = view;
    if (this.closed || this._timer !== null) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      try {
        this._say(demandOf(this._view(), this.here));
      } finally {
        this._at = performance.now(); // once it was said: 100 ms between two, however long this one took
      }
    }, Math.max(0, this._at + EVERY_MS - performance.now()));
  }

  _say(items) {
    const of = new Map([...this._said.keys(), ...this.studies()].map((uid) => [uid, []]));
    for (const { studyUid, ...item } of items) {
      if (!of.has(studyUid)) of.set(studyUid, []);
      of.get(studyUid).push(item);
    }
    for (const [studyUid, all] of of) {
      const list = this.order(studyUid, all);
      if (!list) continue;
      const text = JSON.stringify(list);
      if (text !== (this._said.has(studyUid) ? this._said.get(studyUid) : "[]")) this.send(studyUid, list);
      this._said.set(studyUid, text);
    }
  }

  /**
   * Says it again soon for `studyUid`, with the view it has (or none): something that isn't of the view changed what the
   * host is to bring. The list is sent even if it is the one said last.
   */
  again(studyUid) {
    if (this.closed) return;
    this._said.set(studyUid, "");
    this.want(this._view || (() => ({ panes: [] })));
  }

  /** Nothing is wanted any more. */
  close() {
    this.closed = true;
    clearTimeout(this._timer);
    this._say([]);
  }
}
