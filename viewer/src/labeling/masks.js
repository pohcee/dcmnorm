// The painted labels of labeling() on the images. They are segments of the extension's own, one for each kind of label in a segmentation of
// the images it is on, kept by nobody but the host (`keep: false`). The work (work.js) is what counts and has a mask for each image: they are
// drawn from it, and what the reader paints comes back from the segments.
//
//   createMasks({ session, task, work, owner, isOn, onRead }) ->
//     draw(isRetry)       masks of the work that aren't on the images yet, and those that wait for the reader, dashed
//     dash()              which of them wait for the reader is another
//     erase(label)        a label's pixels go
//     changed(changes)    of "segmentations-changed"
//     refOf(id)           the segment of a label, or null
//     levelOf(image)      -> Promise of the level of a slide that the reader would paint at now, [rows, columns]
//     settled()           -> Promise: what was painted until now is in the work
//     fresh()             -> Promise: segments of ours that an earlier opening left are gone
//     onRead({ kind, image, frame, mask, label })     what the reader painted: the label there was or null, mask null: nothing is left
//     onAway()            the reader painted on an image that isn't in the task; it is gone again
//
// Reading and drawing take a moment each, and come one after the other.
import { MASK } from "./task.js";
import { maskFrom, planesOf } from "./mask.js";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MANUAL = { kind: "manual" };

/** A kind of label as a segment's label. */
export const segmentLabel = ({ id, name, color, type, category, anatomicRegion, laterality }) =>
  Object.fromEntries(Object.entries({ id, name, color, type, category, anatomicRegion, laterality }).filter(([, value]) => value));

/**
 * Masks on images of one series, in the segments of `label`: those that are there, or new ones. masks: [{ sop, frame (from 1), mask }]
 * `list()`: the segmentations that can be used. -> the same, each with where it went: `ref`, and `on`, its image as `segmentations` names it
 */
export async function putMasks(segmentations, { list, label, on, masks, title }) {
  const went = [];
  const isMissing = (error) => error && error.code === "DV_SEG_GRID";
  const levelOf = ({ mask }) => (mask.tiles ? mask.size : null);
  // On a slide the image is that of the segmentation's level.
  const onOf = ({ on: { sop } }, one) => (one.mask.tiles ? { sop, frame: 0 } : { sop: one.sop, frame: one.frame - 1 });
  const bodyOf = (into, some) => ({ size: planesOf(some[0].mask, null).size, planes: some.flatMap((one) => planesOf(one.mask, onOf(into, one)).planes) });
  const isFor = (one, level) =>
    one.on.series === on.series && (!on.study || one.on.study === on.study) && !one.readOnly && (!level || (!!one.level && one.level.totalRows === level[0] && one.level.totalColumns === level[1]));

  async function putInto(into, some) {
    // On a slide each is a segment by itself: they are parts of it that were looked at one after the other.
    const segment = into.level ? null : into.segments.find((each) => each.label && each.label.id === label.id);
    const mask = bodyOf(into, some);
    const ref = { segmentation: into.id, segment: segment ? segment.uid : null };
    if (segment) await segmentations.update(ref, { mask, mode: "add" });
    else ref.segment = await segmentations.add(into.id, { label, source: MANUAL }, mask);
    for (const one of some) went.push({ ...one, ref, on: onOf(into, one) });
  }
  // -> whether they are of its images
  const fits = (into, some) =>
    putInto(into, some).then(() => true, (error) => {
      if (isMissing(error)) return false;
      throw error;
    });

  async function put(some) {
    const level = levelOf(some[0]);
    for (const one of list().filter((each) => isFor(each, level))) if (await fits(one, some)) return;
    const more = level ? { level: { totalRows: level[0], totalColumns: level[1] } } : {};
    for (const { sop } of [{}, ...(some.length === 1 ? some : [])]) {
      const id = await make({ on: { ...on, ...(sop ? { sop } : {}) }, ...more }).catch((error) => {
        if (isMissing(error)) return null; // its images don't fit together
        throw error;
      });
      if (id === null) continue;
      if (await fits(list().find((one) => one.id === id), some)) return;
      await segmentations.remove({ segmentation: id });
    }
    if (some.length === 1) throw new Error("the image has no place for it");
    for (const one of some) await put([one]);
  }
  const make = (options) => segmentations.create({ ...options, title, keep: false });

  const byLevel = new Map();
  for (const one of masks) {
    const key = String(levelOf(one));
    byLevel.set(key, [...(byLevel.get(key) || []), one]);
  }
  for (const [level, some] of byLevel) {
    if (level === "null") await put(some);
    else for (const one of some) await put([one]);
  }
  return went;
}

export function createMasks({ session, task, work, owner, isOn, onRead, onAway, onProblem }) {
  const { segmentations } = session;
  const kinds = task.labels.filter(({ shape }) => shape === MASK);
  const drawn = new Map(); // label's id -> { sop, frame, mask, ref, on }: as it is on the images
  const failed = new Set(); // of those that couldn't be drawn
  let queue = Promise.resolve();
  let dirty = new Map(); // "segmentation/segment" -> { ref, frames: null for all }

  const ours = () => segmentations.list().filter((one) => one.extension === owner);
  const later = (job) => {
    queue = queue.then(() => (isOn() ? job() : undefined)).catch((error) => isOn() && onProblem(error));
    return queue;
  };
  const maskLabels = () => work.items.flatMap((item) => item.labels.filter((label) => label.type === MASK));

  // ---- to the images ----

  async function drawNow(isRetry) {
    if (isRetry) failed.clear();
    const wanted = new Map();
    for (const label of maskLabels()) {
      const image = work.imageOf(label.sop);
      if (label.state === "rejected" || drawn.has(label.id) || failed.has(label.id) || !image) continue;
      const key = `${label.label}/${image.series}`;
      if (!wanted.has(key)) wanted.set(key, { kind: kinds.find(({ id }) => id === label.label), image, labels: [] });
      wanted.get(key).labels.push(label);
    }
    for (const { kind, image, labels } of wanted.values()) {
      try {
        const masks = labels.map(({ id, sop, frame, mask }) => ({ id, sop, frame, mask }));
        for (const { id, ...at } of await putMasks(segmentations, { list: ours, label: segmentLabel(kind), on: { study: image.study, series: image.series }, masks, title: task.title })) drawn.set(id, at);
      } catch (error) {
        labels.filter(({ id }) => !drawn.has(id)).forEach(({ id }) => failed.add(id));
        onProblem(error);
      }
    }
    await dash();
  }
  // Those that wait for the reader have a dashed outline.
  async function dash() {
    const wait = new Map();
    for (const label of maskLabels()) {
      const at = drawn.get(label.id);
      if (!at) continue;
      const key = `${at.ref.segmentation}/${at.ref.segment}`;
      if (!wait.has(key)) wait.set(key, { ref: at.ref, dashed: [] });
      if (label.state === "suggested") wait.get(key).dashed.push(at.on);
    }
    for (const { ref, dashed } of wait.values()) if (isThere(ref)) await segmentations.update(ref, { dashed });
  }
  const isThere = (ref) => ours().some((one) => one.id === ref.segmentation && one.segments.some(({ uid }) => uid === ref.segment));

  async function eraseNow({ id }) {
    const at = drawn.get(id);
    drawn.delete(id);
    if (!at || !isThere(at.ref)) return;
    await segmentations.update(at.ref, { mask: planesOf(at.mask, at.on), mode: "subtract" });
  }

  // ---- from the images ----

  // What a segment has on `frames` (null: on all of them) against what was drawn of its kind.
  async function readNow() {
    const now = dirty;
    dirty = new Map();
    let isChanged = false;
    for (const { ref, frames } of now.values()) {
      const one = ours().find(({ id }) => id === ref.segmentation);
      const segment = one && one.segments.find(({ uid }) => uid === ref.segment);
      const kind = segment && segment.label && kinds.find(({ id }) => id === segment.label.id);
      const found = new Map(); // "sop#frame" -> { image, sop, frame, mask }
      if (kind) {
        const { size, planes } = await segmentations.mask(ref, { encoding: "rle", order: "rows", ...(frames ? { frames } : {}) });
        const image = one.level ? work.images().find((each) => each.slide && each.series === one.on.series) : null;
        if (one.level) {
          const mask = maskFrom({ size, planes }, [one.level.totalRows, one.level.totalColumns]);
          if (mask) found.set("slide", { image, sop: image && image.sop, frame: 1, mask, on: planes[0].on });
        } else for (const plane of planes) {
          const frame = (plane.on.frame || 0) + 1;
          const mask = maskFrom({ size, planes: [plane] });
          if (mask) found.set(`${plane.on.sop}#${frame}`, { image: work.imageOf(plane.on.sop), sop: plane.on.sop, frame, mask, on: plane.on });
        }
      }
      const isAsked = (at) => !frames || frames.some((f) => f.sop === at.sop && (f.frame || 0) + 1 === at.frame);
      for (const [id, at] of [...drawn]) {
        if (!same(at.ref, ref) || !isAsked(at)) continue;
        const key = one && one.level ? "slide" : `${at.sop}#${at.frame}`;
        const is = found.get(key);
        found.delete(key);
        if (is && same(is.mask, at.mask)) continue;
        const label = work.labelOf(id);
        if (is) drawn.set(id, { ...at, mask: is.mask });
        else drawn.delete(id);
        if (label) onRead({ kind, label: label.label, mask: is ? is.mask : null });
        isChanged = true;
      }
      for (const { image, sop, frame, mask, on } of found.values()) {
        const item = image && work.itemOf({ series: image.series, sop, frame });
        if (!item) {
          await segmentations.update(ref, { mask: planesOf(mask, on), mode: "subtract" });
          onAway();
          continue;
        }
        const id = onRead({ kind, label: null, item, sop, frame, mask });
        drawn.set(id, { mask, ref, sop, frame, on });
        isChanged = true;
      }
    }
    if (isChanged) await dash();
    return isChanged;
  }

  function changed(changes) {
    for (const { segmentation, segment, what, by, frames } of changes) {
      if (by !== "reader" || !["mask", "added", "removed"].includes(what)) continue;
      // A segmentation as a whole: each of its segments, also those that went with it.
      const uids = segment ? [segment] : [...new Set([
        ...ours().filter(({ id }) => id === segmentation).flatMap(({ segments }) => segments.map(({ uid }) => uid)),
        ...[...drawn.values()].filter(({ ref }) => ref.segmentation === segmentation).map(({ ref }) => ref.segment),
      ])];
      const isOurs = ours().some(({ id }) => id === segmentation) || [...drawn.values()].some(({ ref }) => ref.segmentation === segmentation);
      if (!isOurs) continue;
      for (const uid of uids) {
        const key = `${segmentation}/${uid}`;
        const before = dirty.get(key);
        const some = what === "mask" && frames ? frames : null;
        dirty.set(key, { ref: { segmentation, segment: uid }, frames: !some || (before && !before.frames) ? null : [...(before ? before.frames : []), ...some] });
      }
    }
    return dirty.size ? later(readNow) : null;
  }

  async function levelNow({ study, series }) {
    const sizeOf = ({ level: { totalRows, totalColumns } }) => [totalRows, totalColumns];
    const id = await segmentations.create({ on: { study, series }, title: task.title, keep: false });
    const level = sizeOf(ours().find((one) => one.id === id));
    await segmentations.remove({ segmentation: id });
    return level;
  }

  return {
    changed,
    refOf: (id) => (drawn.has(id) && isThere(drawn.get(id).ref) ? drawn.get(id).ref : null),
    async levelOf(image) {
      let level = null;
      await later(async () => (level = await levelNow(image)));
      return level;
    },
    draw: (isRetry = false) => later(() => drawNow(isRetry)),
    dash: () => later(dash),
    erase: (label) => later(() => eraseNow(label)),
    // The event comes in a turn of its own after what is done.
    settled: () => new Promise((resolve) => setTimeout(resolve, 0)).then(() => queue),
    fresh: () => later(async () => {
      for (const { id } of ours()) await segmentations.remove({ segmentation: id });
    }),
  };
}
