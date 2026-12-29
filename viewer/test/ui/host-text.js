// What extensions say in the corners of the panes, for the tests of the page (extensions.spec.js) and of the windows on
// other screens (extensions-windows.spec.js). Each works in the Page of either.
//   LONG_LINES               runs in the host's page: window.__list is an extension with more text than there is room for
//                            in every corner, said while window.__said is true
//   own(page), hosts(page)   the viewer's own texts and marks, and the host's boxes, with their places
//   expectApart(page, before)   own() is what it was without the host's text, which is cut and covers nothing; -> hosts()
const { expect } = require("./fixtures");

const LONG_LINES = () => {
  const line = "a text of the host that goes on and on ".repeat(3);
  window.__list = [
    {
      id: "host.long",
      activate: ({ session: s }) => {
        for (const corner of ["tl", "tr", "bl", "br"]) {
          s.overlay.add({ corner, text: () => (window.__said ? `${corner} ${line}` : null) });
          s.overlay.add({ corner, text: () => (window.__said ? Array(12).fill("more").join("\n") : null) });
        }
        s.badges.add({ target: "pane", text: () => (window.__said ? "Badge ".repeat(60) : null) });
      },
    },
  ];
};

const own = (page) =>
  page.evaluate(() => {
    const marks = [".hud-title", ".hud-subtitle", ".hud-study-date", ".hud-prior", ".hud-patient", ".hud-windowlevel", ".hud-zoom"];
    marks.push(".hud-field", ".hud-key", ".btn-reset-view", ".viewport-hud-orientation", ".tile-label");
    return [...document.querySelectorAll(".viewport-pane")].flatMap((pane, i) =>
      [...pane.querySelectorAll(marks.join(", "))].flatMap((el) => {
        const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
        return width && height ? [{ what: `${i} ${el.className} ${el.textContent.trim()}`, left, top, right, bottom }] : [];
      }),
    );
  });
const hosts = (page) =>
  page.locator(".dv-ext-corner").evaluateAll((all) =>
    all.map((el) => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { what: el.textContent, lines: el.children.length, title: el.title, left, top, right, bottom };
    }),
  );
const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

async function expectApart(page, before) {
  const boxes = await hosts(page);
  expect(await own(page)).toEqual(before);
  for (const box of boxes) {
    expect(box.lines).toBeLessThanOrEqual(4);
    expect(box.what).toContain("…");
    expect(box.title.length).toBeGreaterThan(box.what.length);
    for (const mark of before) expect(meet(box, mark), `${box.what} / ${mark.what}`).toBe(false);
    for (const other of boxes) expect(other !== box && meet(box, other), `${box.what} / ${other.what}`).toBe(false);
  }
  return boxes;
}

module.exports = { LONG_LINES, own, hosts, expectApart };
