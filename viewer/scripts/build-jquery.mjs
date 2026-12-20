// Writes src/shell/jquery.js: the vendored jQuery and Bootstrap as one ES module, so that the viewer has its own and
// the page's `$`, `jQuery` and their plugins are neither read nor written.
//
//   node scripts/build-jquery.mjs            write it (npm run build:jquery), after a change of a file in SOURCES
//   node scripts/build-jquery.mjs --check    exit 1 when it is not what the sources give (as test/shell.test.js)
//
// jQuery sees a CommonJS `module`, so it makes no global; Bootstrap takes the `jQuery` of the function it is in. EDITS
// are the changes to their text. Sizzle's feature tests put an element into <html> for a moment each time the selector
// engine changes documents; the tests give the same answers on the element alone. And jQuery's stores of what it knows
// about elements are reachable, for jquery-private.js to empty them when the viewer closes, and the property it leaves
// on window and document has a DV name. Bootstrap acts on data-dv-toggle, not data-toggle: the page's Bootstrap listens
// on the document for data-toggle, and would act on the viewer's menus a second time. A dialog that has opened takes the
// focus by takeFocus() (jquery-private.js), and not in any case.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OUT = "src/shell/jquery.js";
export const SOURCES = ["app/vendor/jquery-2.1.3/jquery.min.js", "app/vendor/bootstrap-3.3.6/js/bootstrap.min.js"];
const EDITS = [
  ["o.appendChild(a).id=u", "a.id=u"],
  ['o.appendChild(a).innerHTML="<a id=', 'a.innerHTML="<a id='],
  ["var L=new K,M=new K,", "var L=new K,M=new K;n._stores=[L,M];var "],
  ['expando:"jQuery"+', 'expando:"DVjQuery"+'],
];
const FOCUS = ['d.$element.trigger("focus").trigger(f)', "d.takeFocus().trigger(f)"]; // with a transition and without

export function buildJquery(root = ROOT) {
  let [jquery, bootstrap] = SOURCES.map((file) =>
    readFileSync(join(root, file), "utf8")
      .replace(/\n\/\/# sourceMappingURL=.*/, "")
      .trim(),
  );
  for (const [from, to] of EDITS) {
    if (jquery.split(from).length !== 2) throw new Error(`build-jquery: ${SOURCES[0]} has no single "${from}"`);
    jquery = jquery.replace(from, () => to);
  }
  if (bootstrap.split(FOCUS[0]).length !== 3) throw new Error(`build-jquery: ${SOURCES[1]} has no two "${FOCUS[0]}"`);
  bootstrap = bootstrap.replaceAll(...FOCUS).replaceAll("data-toggle", "data-dv-toggle");
  return `// Made by scripts/build-jquery.mjs (npm run build:jquery) from these two, with the changes it names; their licences are in
// the same folders:
// @from "../../${SOURCES[0]}"
// @from "../../${SOURCES[1]}"
export const jQuery = (function () {
const module = { exports: {} }, define = undefined;
${jquery}
const jQuery = module.exports;
${bootstrap}
return jQuery;
})();
`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = buildJquery();
  const out = join(ROOT, OUT);
  if (process.argv.includes("--check")) {
    if (readFileSync(out, "utf8") !== text) {
      console.error(`build-jquery: ${OUT} is not what its sources give: run \`npm run build:jquery\``);
      process.exit(1);
    }
  } else {
    writeFileSync(out, text);
    console.log(`build-jquery: ${relative(process.cwd(), out)}, ${text.length} bytes`);
  }
}
