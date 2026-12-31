// The list of what a study has beside its images (src/viewer/object-list.js), closed at first.
const { expect } = require("./fixtures");

/** Opens `list` (an .object-list), if it isn't. */
async function openList(list) {
  const head = list.locator(".ol-head");
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  await expect(list.locator(".ol-body")).toBeVisible();
}
/** Rows by a text or by { kind }, seen or not. */
const rows = (page, of = {}) => (of.kind ? page.locator(`.ol-row[data-object-kind="${of.kind}"]`) : page.locator(".ol-row", { hasText: of }));
/** Shows the first of them, as a reader does by its name. */
async function openRow(page, of) {
  const row = rows(page, of).first();
  await openList(page.locator(".object-list", { has: page.locator(".ol-row") }).filter({ has: row }).first());
  await row.locator(".ol-open").click();
}

module.exports = { openList, openRow, rows };
