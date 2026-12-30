// Changes of one rule of the text on the images, as the editor makes them (overlay-editor.js): where a value goes, and what gives way.
// A place: { corner, line, index }.
import { CORNERS, LIMITS } from "../overlay-rules/check.js";
import { VALUES } from "../overlay-rules/defaults.js";

const isOwn = ({ value }) => !!value && !!VALUES[value].own;
const isAlone = ({ value }) => !!value && !!VALUES[value].alone;

/** An id that no rule of `rules` has. */
export function freeId(rules, base = "rule") {
  const taken = new Set(rules.map(({ id }) => id));
  for (let n = 1; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Where `value` (the object itself) is in the rule, or null. */
export function placeOf(rule, value) {
  for (const corner of CORNERS) {
    for (const [line, values] of (rule.corners[corner] || []).entries()) {
      const index = values.indexOf(value);
      if (index >= 0) return { corner, line, index };
    }
  }
  return null;
}
export const valueAt = (rule, { corner, line, index }) => ((rule.corners[corner] || [])[line] || [])[index] || null;

function drop(rule, value) {
  const at = placeOf(rule, value);
  if (!at) return;
  const lines = rule.corners[at.corner];
  lines[at.line].splice(at.index, 1);
  if (!lines[at.line].length) lines.splice(at.line, 1);
}
const ownOne = (rule, id) => CORNERS.flatMap((corner) => (rule.corners[corner] || []).flat()).find(({ value }) => value === id) || null;

/** The rule sets `corner` from now on, with `lines` (what the pane has there): without what the rule has elsewhere. */
export function takeCorner(rule, corner, lines = []) {
  const kept = lines.map((line) => line.filter((value) => !isOwn(value) || !ownOne(rule, value.value)).map((value) => ({ ...value })));
  rule.corners[corner] = kept.filter((line) => line.length).slice(0, LIMITS.lines);
}

/**
 * Puts `value` in the rule, whether it is new or somewhere in it already. to: { corner, line, index }; without `line` on a new last line, with
 * `isNew` on a new one before `line`. -> its place, or null when there is no room: then nothing has changed.
 */
export function put(rule, value, to) {
  const before = structuredClone(rule.corners);
  const known = isOwn(value) ? ownOne(rule, value.value) : null;
  const moved = known || value;
  const lines = (rule.corners[to.corner] = rule.corners[to.corner] || []);
  const target = to.isNew || to.line === undefined ? null : lines[to.line];
  const next = to.isNew ? lines[to.line] : target; // a new line goes before this one
  const beside = target && to.index !== undefined ? target[to.index] : null;
  // On itself, or beside its own line where it is alone: it is there already.
  if (beside === moved || (next && next.length === 1 && next[0] === moved)) return placeOf(rule, moved);
  drop(rule, moved);
  const canJoin = target && lines.includes(target) && !isAlone(moved) && !target.some(isAlone);
  if (canJoin && target.length < LIMITS.values) {
    const at = beside ? target.indexOf(beside) : target.length;
    target.splice(at, 0, moved);
  } else if (!canJoin && lines.length < LIMITS.lines) {
    const at = next && lines.includes(next) ? lines.indexOf(next) + (to.isNew ? 0 : 1) : lines.length;
    lines.splice(at, 0, [moved]);
  } else {
    rule.corners = before;
    return null;
  }
  return placeOf(rule, moved);
}

export function remove(rule, place) {
  const value = valueAt(rule, place);
  if (value) drop(rule, value);
}

const BESIDE = { left: { tr: "tl", br: "bl" }, right: { tl: "tr", bl: "br" }, up: { bl: "tl", br: "tr" }, down: { tl: "bl", tr: "br" } };

/** One step: along the line, to a line of its own, to the next line, to the next corner -> the new place, or null for no room or the end. */
export function step(rule, place, way) {
  const { corner, line, index } = place;
  const lines = rule.corners[corner];
  const values = lines[line];
  const value = values[index];
  if (way === "left" || way === "right") {
    const other = index + (way === "left" ? -1 : 1);
    if (values[other]) {
      [values[index], values[other]] = [values[other], value];
      return { corner, line, index: other };
    }
    return BESIDE[way][corner] ? put(rule, value, { corner: BESIDE[way][corner] }) : null;
  }
  const isUp = way === "up";
  if (values.length > 1) return put(rule, value, { corner, line: isUp ? line : line + 1, isNew: true });
  const other = line + (isUp ? -1 : 1);
  if (!lines[other]) return BESIDE[way][corner] ? put(rule, value, { corner: BESIDE[way][corner], ...(isUp ? {} : { line: 0, isNew: true }) }) : null;
  if (isAlone(value) || lines[other].some(isAlone) || lines[other].length >= LIMITS.values) {
    [lines[line], lines[other]] = [lines[other], values];
    return { corner, line: other, index: 0 };
  }
  return put(rule, value, { corner, line: other, ...(isUp ? {} : { index: 0 }) });
}
