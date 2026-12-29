// Writes src/shell/viewer.css, the one stylesheet mount() loads: the viewer's own sheets (app/css) and the vendored
// Bootstrap and Font Awesome ones, every rule confined to the mounted element.
//
//   node scripts/build-css.mjs            write it (npm run build:css), after any change to a sheet in SOURCES
//   node scripts/build-css.mjs --check    exit 1 when it is not what the sources give (test/shell.test.js checks too)
//
// What it does to a rule:
//   - the selector gets SCOPE in front; html, body and :root are that element itself. SCOPE counts as an id: a host's
//     own rule for `button`, `.modal` or `.btn-group > .btn:not(:last-child)` then loses to the viewer's, whichever
//     comes later;
//   - @keyframes and @font-face names, which are the whole page's, get a "dv-" / "DV " prefix, wherever they're used
//     too;
//   - rem becomes px (10 px, Bootstrap's root size): the root element is the host's;
//   - vh and vw are of the viewer's element, not of the window (cqh, cqw; app/css/viewer.css makes the element a
//     container), and so is a width an @media rule asks for (@container);
//   - data-toggle is data-dv-toggle, as in the viewer's own Bootstrap (scripts/build-jquery.mjs);
//   - @-ms-viewport, which is about the page, goes; comments go, but for licences (/*!).
// RESET comes first: what a host's rules for plain elements, their pseudo-elements and svg would leave is undone.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OUT = "src/shell/viewer.css";
export const SOURCES = [
  "app/vendor/bootstrap-3.3.6/css/bootstrap.min.css",
  "app/vendor/fontawesome-free-5.0.6/css/all.css",
  "app/css/base.css",
  "app/css/dv-brand.css",
  "app/css/viewer.css",
  "app/css/local.css",
  "app/css/sources.css",
  "app/css/panels.css",
  "app/css/segments.css",
  "app/css/phone.css",
  "app/css/tablet.css",
];
export const SCOPE = ".dv-viewer:not(#_)";
const ROOT_FONT_PX = 10;

// `all: revert` would also undo an svg's presentation attributes, `revert-layer` leaves them; what a host says of svg
// in a cascade layer stays with it, so the usual ones are named. A host's ::-webkit-scrollbar can't be undone, only
// turned off by a scrollbar-color, which everything inherits: the colours are those Chromium draws without one.
const RESET = `${SCOPE} { all: initial; display: block; visibility: inherit; direction: ltr; unicode-bidi: isolate; \
scrollbar-color: #8b8b8b #fcfcfc; }
${SCOPE} :where(:not(svg, svg *)) { all: revert; }
${SCOPE} :where(svg, svg *) { all: revert-layer; }
${SCOPE} :where(svg) { display: inline; vertical-align: baseline; margin: 0; max-width: none; }
${["::before", "::after"].map((name) => `${SCOPE}${name}, ${SCOPE} *${name}`).join(", ")} { all: revert; }
${["::placeholder", "::marker", "::selection", "::file-selector-button"]
  .map((name) => `${SCOPE} *${name} { all: revert; }\n`)
  .join("")}`;

// [{ prelude, body, rules? }]: body is a declaration block's text, rules a nested list (@media, @supports, @container).
function parse(css) {
  let at = 0;
  const skip = () => {
    for (;;) {
      while (/\s/.test(css[at] || "")) at++;
      if (!css.startsWith("/*", at)) return null;
      const end = css.indexOf("*/", at) + 2;
      const comment = css.slice(at, end);
      at = end;
      if (comment.startsWith("/*!")) return comment;
    }
  };
  // The text up to one of `stops` outside strings, parentheses and comments.
  const until = (stops) => {
    let out = "";
    let depth = 0;
    while (at < css.length) {
      const c = css[at];
      if (css.startsWith("/*", at)) {
        at = css.indexOf("*/", at) + 2;
        continue;
      }
      if (c === "\\") {
        out += css.slice(at, at + 2);
        at += 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const from = at++;
        while (css[at] !== c) at += css[at] === "\\" ? 2 : 1;
        out += css.slice(from, ++at);
        continue;
      }
      if (c === "(") depth++;
      if (c === ")") depth--;
      if (!depth && stops.includes(c)) return out.trim();
      out += c;
      at++;
    }
    return out.trim();
  };
  const list = (nested) => {
    const rules = [];
    for (;;) {
      const licence = skip();
      if (licence) {
        rules.push({ licence });
        continue;
      }
      if (at >= css.length) {
        if (nested) throw new Error("build-css: a block is not closed");
        return rules;
      }
      if (css[at] === "}") {
        if (!nested) throw new Error(`build-css: a stray } at ${at}`);
        at++;
        return rules;
      }
      const prelude = until("{;");
      if (css[at] === ";") {
        at++;
        if (/^@charset/i.test(prelude)) continue;
        throw new Error(`build-css: ${prelude} is not supported`);
      }
      at++;
      if (/^@(media|supports|container)/.test(prelude) || /^@[-a-z]*keyframes/.test(prelude))
        rules.push({ prelude, rules: list(true) });
      else {
        rules.push({ prelude, body: until("}") });
        at++;
      }
    }
  };
  return list(false);
}

export function splitSelectors(text) {
  const out = [""];
  let depth = 0;
  for (const c of text) {
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (c === "," && !depth) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
}

// .modal-open is Bootstrap's class for <body>: here the viewer's element has it (src/shell/jquery-private.js).
export function scopeSelector(selector) {
  if (/^\.modal-open(?![\w-])/.test(selector)) return SCOPE + selector;
  const root = /^(?:html\s+body|html|body|:root)(?![\w-])/.exec(selector);
  if (root) return SCOPE + selector.slice(root[0].length);
  return (selector.startsWith("*") ? `${SCOPE}${selector.slice(1)}, ` : "") + `${SCOPE} ${selector}`;
}

// "(max-width: 900px)", alone or with others of its kind: about the element's width. Any other condition is the
// device's.
function scopeCondition(prelude) {
  const widths = /^@media\s+(?:screen\s+and\s+)?((?:\(\s*(?:min|max)-width\s*:[^()]+\)(?:\s+and\s+)?)+)$/.exec(prelude);
  return widths ? `@container dv-viewer ${widths[1]}` : prelude;
}

const isKeyframes = (prelude) => /^@[-a-z]*keyframes/.test(prelude || "");

// The @keyframes and @font-face names the sheets define.
function pageNames(sheets) {
  const frames = new Set();
  const fonts = new Set();
  const look = (list) => {
    for (const rule of list) {
      if (isKeyframes(rule.prelude)) frames.add(rule.prelude.split(/\s+/)[1]);
      else if (rule.rules) look(rule.rules);
      else if (rule.prelude === "@font-face") fonts.add(/font-family:\s*([^;]+)/.exec(rule.body)[1].trim());
    }
  };
  sheets.forEach(look);
  return { frames, fonts };
}

export function scopeCss(css, { from, to = OUT, names } = {}) {
  const rules = parse(css);
  const { frames, fonts } = names || pageNames([rules]);
  // "Font Awesome\ 5 Free" and 'Glyphicons Halflings' -> "DV Font Awesome 5 Free", "DV Glyphicons Halflings"
  const fontName = (name) => `"DV ${name.replace(/["']/g, "").replace(/\\ /g, " ")}"`;
  const declarations = (body) => {
    let out = body.replace(/\s*\n\s*/g, " ").trim();
    out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (all, quote, ref) => {
      if (!from || /^(data:|#)/.test(ref)) return all;
      const [, path, rest] = /^([^?#]*)(.*)$/.exec(ref);
      return `url(${posix.relative(posix.dirname(to), posix.join(posix.dirname(from), path))}${rest})`;
    });
    out = out.replace(
      /(^|[;\s])((?:-webkit-|-o-)?animation(?:-name)?:)([^;]+)/g,
      (all, pre, name, value) =>
        pre +
        name +
        value
          .split(/([\s,]+)/)
          .map((word) => (frames.has(word) ? `dv-${word}` : word))
          .join(""),
    );
    for (const font of fonts)
      out = out.replaceAll(font, fontName(font)).replaceAll(`'${font.replace(/['"]/g, "")}'`, fontName(font));
    out = out.replace(/(\d)v([hw])\b/g, "$1cq$2");
    return out.replace(/(\d*\.?\d+)rem\b/g, (all, n) => `${Number((Number(n) * ROOT_FONT_PX).toFixed(4))}px`);
  };
  const print = (list, indent) =>
    list
      .map((rule) => {
        if (rule.licence) return `${indent}${rule.licence}\n`;
        if (isKeyframes(rule.prelude)) {
          const steps = rule.rules
            .map((step) => `${indent}  ${step.prelude} { ${declarations(step.body)} }\n`)
            .join("");
          return `${indent}${rule.prelude.replace(/\s+(\S+)$/, " dv-$1")} {\n${steps}${indent}}\n`;
        }
        if (rule.rules)
          return `${indent}${scopeCondition(rule.prelude.replace(/\s+/g, " "))} {\n${print(rule.rules, indent + "  ")}${indent}}\n`;
        if (rule.prelude === "@-ms-viewport") return "";
        if (rule.prelude.startsWith("@") && rule.prelude !== "@font-face")
          throw new Error(`build-css: ${rule.prelude} is not supported`);
        const selector = rule.prelude.startsWith("@")
          ? rule.prelude
          : splitSelectors(rule.prelude).map(scopeSelector).join(", ");
        return rule.body ? `${indent}${selector} { ${declarations(rule.body)} }\n` : "";
      })
      .join("");
  return print(rules, "");
}

export function buildCss(root = ROOT) {
  const sheets = SOURCES.map((file) =>
    readFileSync(join(root, file), "utf8").replaceAll("data-toggle", "data-dv-toggle"),
  );
  const names = pageNames(sheets.map(parse));
  const parts = SOURCES.map((file, i) => `/* ${file} */\n${scopeCss(sheets[i], { from: file, names })}`);
  return `/* Made by scripts/build-css.mjs from the sheets named below: change those, then run \`npm run build:css\`. */\n${RESET}${parts.join("")}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const css = buildCss();
  const out = join(ROOT, OUT);
  if (process.argv.includes("--check")) {
    if (readFileSync(out, "utf8") !== css) {
      console.error(`build-css: ${OUT} is not what its sources give: run \`npm run build:css\``);
      process.exit(1);
    }
  } else {
    writeFileSync(out, css);
    console.log(`build-css: ${relative(process.cwd(), out)}, ${css.length} bytes`);
  }
}
