// What mount() puts on a page (src/shell/): the made files are what their sources give, and every rule, script and
// dialog stays the viewer's own.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("src/shell/viewer.css and jquery.js are up to date", async () => {
  const { buildCss, OUT: css } = await import("../scripts/build-css.mjs");
  const { buildJquery, OUT: jquery } = await import("../scripts/build-jquery.mjs");
  assert.ok(buildCss() === read(css), `${css} is not what app/css and the vendored sheets give: run npm run build:css`);
  assert.ok(buildJquery() === read(jquery), `${jquery} is not what the vendored files give: run npm run build:jquery`);
});

test("a rule is confined to the viewer's element", async () => {
  const { scopeCss, scopeSelector, splitSelectors, SCOPE } = await import("../scripts/build-css.mjs");
  assert.equal(scopeSelector(".btn > a"), `${SCOPE} .btn > a`);
  assert.equal(scopeSelector("body"), SCOPE);
  assert.equal(scopeSelector("html body .x"), `${SCOPE} .x`);
  assert.equal(scopeSelector("body.local-viewer .x"), `${SCOPE}.local-viewer .x`);
  assert.equal(scopeSelector(":root"), SCOPE);
  assert.equal(scopeSelector(".modal-open .modal"), `${SCOPE}.modal-open .modal`);
  assert.equal(scopeSelector("*:before"), `${SCOPE}:before, ${SCOPE} *:before`);
  assert.deepEqual(splitSelectors("a:not(.b, .c),\n  d[e=','] > f"), ["a:not(.b, .c)", "d[e=','] > f"]);
  assert.equal(
    scopeCss(
      "@media print { a, body { margin: 2rem; } }\n@keyframes spin { to { top: 0 } }\n.x { animation: spin 1s; background: url('../img/a.png') }",
      {
        from: "app/css/a.css",
      },
    )
      .replace(/\s+/g, " ")
      .trim(),
    `@media print { ${SCOPE} a, ${SCOPE} { margin: 20px; } } @keyframes dv-spin { to { top: 0 } } ${SCOPE} .x { animation: dv-spin 1s; background: url(../../app/img/a.png) }`,
  );
  // Sizes of the window are the element's; a condition about the device stays.
  assert.equal(
    scopeCss(
      "@media (max-width: 900px) { .x { width: min(92vw, 10px); max-height: 60.5vh } }\n@media screen and (min-width:768px) and (max-width:991px) { .y { top: 0 } }\n@media (prefers-reduced-motion: reduce) { .z { top: 0 } }",
    )
      .replace(/\s+/g, " ")
      .trim(),
    `@container dv-viewer (max-width: 900px) { ${SCOPE} .x { width: min(92cqw, 10px); max-height: 60.5cqh } } ` +
      `@container dv-viewer (min-width:768px) and (max-width:991px) { ${SCOPE} .y { top: 0 } } ` +
      `@media (prefers-reduced-motion: reduce) { ${SCOPE} .z { top: 0 } }`,
  );
});

test("no rule of the made sheet reaches outside the viewer's element", async () => {
  const { splitSelectors, SCOPE } = await import("../scripts/build-css.mjs");
  const css = read("src/shell/viewer.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const outside = [];
  for (const [, prelude] of css.matchAll(/([^{}]+)\{/g)) {
    const text = prelude.trim();
    if (/^(@|from$|to$|[\d.]+%)/.test(text)) {
      const name = /^@[-a-z]*keyframes (\S+)/.exec(text);
      if (name && !name[1].startsWith("dv-")) outside.push(text);
      continue;
    }
    for (const selector of splitSelectors(text))
      if (!selector.startsWith(SCOPE) && !/^([\d.]+%|from|to)$/.test(selector)) outside.push(selector);
  }
  assert.deepEqual(outside, []);
  for (const [, family] of css.matchAll(/@font-face\s*\{[^}]*font-family:\s*([^;}]+)/g)) assert.match(family, /^"DV /);
});

test("the More tools panel has a place for every control it can hold", () => {
  const { ToolbarOverflow } = require("../src/viewer/toolbar-overflow.js");
  const places = new Set(
    [...read("app/css/panels.css").matchAll(/\[data-tb-slot="(\d+)"\]/g)].map((m) => Number(m[1])),
  );
  assert.deepEqual(
    [...places].sort((a, b) => a - b),
    Array.from({ length: ToolbarOverflow.ITEMS.length }, (_, i) => i),
  );
});

test("every script mount loads is there, once", () => {
  const list = /const SCRIPTS = \[([\s\S]*?)\];/.exec(read("src/shell/load.js"))[1];
  const scripts = [...list.matchAll(/"\.\.\/([^"]+)"/g)].map((m) => `src/${m[1]}`);
  assert.equal(new Set(scripts).size, scripts.length);
  for (const file of scripts) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
});

// A policy without 'unsafe-inline' refuses a style attribute in HTML text (src/index.js sets the markup's own).
test("no script writes a style attribute or a <style> into HTML", () => {
  const found = [];
  const look = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) look(file);
      else if (entry.name.endsWith(".js")) {
        read(file)
          .split("\n")
          .forEach((line, i) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (
              /<[a-z][^>]*\sstyle=|<style|setAttribute\(["']style|\.attr\(["']style|createElement\(["']style/.test(line)
            )
              found.push(`${file}:${i + 1}`);
          });
      }
    }
  };
  look("src/viewer");
  assert.deepEqual(found, []);
});
