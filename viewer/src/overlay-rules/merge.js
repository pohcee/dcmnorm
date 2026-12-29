// A reader's changes brought to rules that were changed elsewhere meanwhile: rule by rule, so that two people, or two windows,
// can each change their own.
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
// Whatever the order of an object's members: some databases give them back in one of their own.
const sorted = (_, value) => (isObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
/** Whether two sets, or parts of one, say the same. */
export const same = (a, b) => JSON.stringify(a, sorted) === JSON.stringify(b, sorted);

/**
 * opened, edited: the set as the reader found and left it. stored: as it is now where it is kept.
 * -> { set, conflicts }: `stored` with what the reader changed. conflicts: ids of rules that both changed, where the reader's is in `set`.
 */
export function mergeSets(opened, edited, stored) {
  const by = (set) => new Map(((set && set.rules) || []).map((rule) => [rule.id, rule]));
  const [was, mine, now] = [by(opened), by(edited), by(stored)];
  const conflicts = [];
  const kept = new Map(now);
  for (const id of new Set([...was.keys(), ...mine.keys()])) {
    if (same(was.get(id), mine.get(id))) continue;
    if (!same(was.get(id), now.get(id)) && !same(mine.get(id), now.get(id))) conflicts.push(id);
    if (mine.has(id)) kept.set(id, mine.get(id));
    else kept.delete(id);
  }
  // In the reader's order when they changed it, with what is new elsewhere after the rule that it stands behind there.
  const orderOf = (map) => [...map.keys()];
  const isMoved = !same(orderOf(was).filter((id) => mine.has(id)), orderOf(mine).filter((id) => was.has(id)));
  const [first, second] = isMoved || same(orderOf(was), orderOf(now)) ? [mine, now] : [now, mine];
  const order = orderOf(first).filter((id) => kept.has(id));
  const other = orderOf(second);
  other.forEach((id, i) => {
    if (!kept.has(id) || order.includes(id)) return;
    const before = other.slice(0, i).reverse().find((one) => order.includes(one));
    order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id);
  });
  const { defaults: ownDefaults } = same((opened || {}).defaults, edited.defaults) ? stored || edited : edited;
  return { set: { version: 1, ...(ownDefaults === false ? { defaults: false } : {}), rules: order.map((id) => kept.get(id)) }, conflicts };
}
