// What several labelers said of the same images, side by side (docs/viewer.md "Several labelers"). No page, and nothing is changed.
//
//   compareResults(task, [{ reader, result }], { overlap }) -> { readers, items, compared, differing }
//
// Whoever has finished an item ("done") counts for it. Marks of different readers are the same finding when they are of one label,
// on one frame, and in one place: of areas the boxes around them overlap by `overlap` or more (what they share, of what they
// cover together), of masks the pixels themselves do, of lines and arrows each point is within 2% of the image's longer side.
import { SHAPES } from "../extensions/own-annotations.js";
import { isMask, sharePart } from "./mask.js";
import { MASK } from "./task.js";

const AREAS = ["rect", "ellipse", "polygon", "freehand"];
const NEAR = 0.02;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function boxOf(points) {
  const [xs, ys] = [0, 1].map((i) => points.map((p) => p[i]));
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function shared(a, b) {
  const [p, q] = [boxOf(a), boxOf(b)];
  const area = ([left, top, right, bottom]) => Math.max(0, right - left) * Math.max(0, bottom - top);
  const both = area([Math.max(p[0], q[0]), Math.max(p[1], q[1]), Math.min(p[2], q[2]), Math.min(p[3], q[3])]);
  const all = area(p) + area(q) - both;
  return all > 0 ? both / all : 0;
}

// How much two marks are in one place, from 0 to 1; null: they aren't.
function likeness(a, b, overlap) {
  if (a.type !== b.type || a.sop !== b.sop || (a.frame || 1) !== (b.frame || 1)) return null;
  if (a.type === MASK || AREAS.includes(a.type)) {
    const part = a.type === MASK ? sharePart(a.mask, b.mask) : shared(a.points, b.points);
    return part >= overlap ? part : null;
  }
  if (a.points.length !== b.points.length) return null;
  const near = NEAR * Math.max(a.columns || 0, a.rows || 0, b.columns || 0, b.rows || 0);
  const apart = (points) => Math.max(...points.map(([x, y], i) => Math.hypot(x - a.points[i][0], y - a.points[i][1])));
  // An arrow has a tip; the others can be drawn from either end.
  const far = Math.min(apart(b.points), a.type === "arrow" ? Infinity : apart([...b.points].reverse()));
  return far <= near ? 1 - far / (near || 1) : null;
}

// The marks of one label, a list for each reader, as findings: [{ marks: [mark or null, for each reader] }]. The likest go together first.
function findingsOf(lists, overlap) {
  const findings = lists.flatMap((marks, i) => marks.map((mark) => ({ marks: lists.map((_, n) => (n === i ? mark : null)) })));
  const homes = new Map(findings.map((finding) => [finding.marks.find(Boolean), finding]));
  const pairs = [];
  lists.forEach((marks, i) => {
    for (const a of marks) for (const b of lists.slice(i + 1).flat()) {
      const like = likeness(a, b, overlap);
      if (like !== null) pairs.push({ a, b, like });
    }
  });
  pairs.sort((p, q) => q.like - p.like);
  const gone = new Set();
  for (const { a, b } of pairs) {
    // Into the earlier one: the order is that of the first reader's marks.
    const [to, from] = [homes.get(a), homes.get(b)].sort((p, q) => findings.indexOf(p) - findings.indexOf(q));
    if (to === from || to.marks.some((mark, i) => mark && from.marks[i])) continue; // one of each reader's
    from.marks.forEach((mark, i) => {
      if (!mark) return;
      to.marks[i] = mark;
      homes.set(mark, to);
    });
    gone.add(from);
  }
  return findings.filter((finding) => !gone.has(finding));
}

const isMark = (label) => !!label && label.state === "accepted" && (label.type === MASK ? isMask(label.mask) : isDrawn(label));
const isDrawn = (label) => Object.hasOwn(SHAPES, label.type) && Array.isArray(label.points) && label.points.length > 0;

export function compareResults(task, given, { overlap = 0.5 } = {}) {
  if (!Array.isArray(given) || given.some((one) => !one || typeof one.reader !== "string" || !one.reader || !one.result || !Array.isArray(one.result.items))) {
    throw new TypeError("compareResults: a list of { reader, result } must be given");
  }
  if (new Set(given.map(({ reader }) => reader)).size !== given.length) throw new TypeError("compareResults: each reader needs a name of their own");
  if (!(overlap > 0 && overlap <= 1)) throw new TypeError("compareResults: overlap must be above 0 and at most 1");
  const [{ result: first } = {}] = given;
  for (const { reader, result } of given) {
    if (!result.task || result.task.id !== task.id || result.unit !== task.unit) throw new Error(`the result of "${reader}" is of another task`);
    if (result.study !== first.study) throw new Error(`the result of "${reader}" is of another study`);
  }
  const byKey = given.map(({ result }) => new Map(result.items.map((item) => [item.key, item])));
  const keys = [...new Set(byKey.flatMap((items) => [...items.keys()]))];

  const items = keys.map((key) => {
    const theirs = byKey.map((all) => all.get(key) || null);
    const statuses = theirs.map((item) => (item ? item.status : "todo"));
    const done = statuses.flatMap((status, i) => (status === "done" ? [i] : []));
    const isCompared = done.length > 1;
    const labels = task.labels.flatMap(({ id }) =>
      findingsOf(theirs.map((item) => (item ? item.labels.filter((label) => isMark(label) && label.label === id) : [])), overlap).map(({ marks }) => ({
        label: id,
        agreed: isCompared && marks.some((mark, i) => mark && done.includes(i)) ? done.every((i) => marks[i]) : null,
        marks,
      })),
    );
    const answers = task.questions.flatMap(({ id }) => {
      const values = theirs.map((item) => {
        const said = item && item.answers && item.answers[id];
        return said && said.state === "accepted" ? said.value : null;
      });
      return values.every((value) => value === null) ? [] : [{ question: id, agreed: isCompared ? done.every((i) => same(values[i], values[done[0]])) : null, values }];
    });
    const { series = null, sop = null, frame = null } = theirs.find(Boolean);
    return { key, series, sop, frame, statuses, differs: isCompared ? [...labels, ...answers].some(({ agreed }) => agreed === false) : null, labels, answers };
  });
  return {
    readers: given.map(({ reader }) => reader),
    items,
    compared: items.filter(({ differs }) => differs !== null).length,
    differing: items.filter(({ differs }) => differs).length,
  };
}
