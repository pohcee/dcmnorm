// The texts of the viewer that are translated (src/viewer/i18n.js), read from its source: every t(text, params) and
// tn(one, other, n, params) call, and the markup's texts and the attributes people read (src/shell/language.js
// translate()). The translator of a file is what it takes out of DVI18n (`const { t, tn } = ...DVI18n...` or
// `... require("./i18n.js")`), or DVI18n.t / DVI18n.tn themselves; its text has to be a plain literal.
//
//   node test/i18n-texts.js [--files src/viewer/a.js,...] [--fragment es.json [--language es-419]]
//     prints the texts of those files (all by default) as JSON, or, with --fragment, what a catalog fragment (English
//     text -> translation) lacks, has too much of, or has with other placeholders or plural forms.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const eslintScope = require("eslint-scope");

const ROOT = path.join(__dirname, "..");
const SOURCES = ["src", "app"];
// language.js translates the markup by its keys; jquery.js and the vendored packages are not the viewer's words.
const SKIP = [/^src\/messages\//, /^src\/viewer\/i18n\.js$/, /^src\/shell\/language\.js$/, /^src\/shell\/jquery\.js$/, /\/vendor\//];
// Files whose functions are given the translator, as `t`: they also run without a viewer.
const GIVEN = ["src/overlay-rules/roles.js"];
const MARKUP = "src/shell/markup.js";
const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", hellip: "\u2026", times: "\u00d7", mdash: "\u2014",
  ndash: "\u2013", rarr: "\u2192", larr: "\u2190", uarr: "\u2191", darr: "\u2193", middot: "\u00b7", deg: "\u00b0",
  plusmn: "\u00b1", bull: "\u2022", laquo: "\u00ab", raquo: "\u00bb", copy: "\u00a9", lsquo: "\u2018", rsquo: "\u2019",
  ldquo: "\u201c", rdquo: "\u201d", micro: "\u00b5", sup2: "\u00b2", sup3: "\u00b3", frac12: "\u00bd",
};

function listFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".js") && !SKIP.some((re) => re.test(rel))) out.push(rel);
    }
  };
  SOURCES.forEach(walk);
  return out.sort();
}

function walk(node, visit, parent = null) {
  visit(node, parent);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) value.forEach((v) => v && typeof v.type === "string" && walk(v, visit, node));
    else if (value && typeof value.type === "string" && key !== "parent") walk(value, visit, node);
  }
}

const literal = (node) => {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
};

// DVI18n, globalThis.DVI18n, root.DVI18n, `typeof DVI18n ... ? DVI18n : require("./i18n.js")`
function isTranslatorSource(code, node) {
  if (!node) return false;
  const text = code.slice(node.start, node.end);
  return /\bDVI18n\b/.test(text) || /require\(\s*["'][./]*(viewer\/)?i18n(\.js)?["']\s*\)/.test(text);
}

/** -> { texts: [{ kind: "t", text, line } | { kind: "tn", one, other, line }], problems: ["file:line: ..."] } */
function textsOfCode(code, file) {
  let ast = null;
  let sourceType = "module";
  for (const type of ["module", "script"]) {
    try {
      ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: type, locations: true, ranges: true, allowHashBang: true });
      sourceType = type;
      break;
    } catch (error) {
      if (type === "script") throw new Error(`${file}: ${error.message}`);
    }
  }
  const scopes = eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType });
  const texts = [];
  const problems = [];
  const at = (node) => `${file}:${node.loc.start.line}`;
  const translators = new Map(); // eslint-scope variable -> "t" | "tn"
  walk(ast, (node) => {
    if (node.type !== "VariableDeclarator" || !node.id || node.id.type !== "ObjectPattern") return;
    if (!isTranslatorSource(code, node.init)) return;
    for (const property of node.id.properties) {
      if (property.type !== "Property" || property.computed) continue;
      const name = property.key.name || property.key.value;
      if (name !== "t" && name !== "tn") continue;
      if (property.value.type !== "Identifier") {
        problems.push(`${at(property)}: the translator ${name} is taken under no plain name`);
        continue;
      }
      for (const scope of scopes.scopes) {
        const variable = scope.set.get(property.value.name);
        if (variable && variable.defs.some((def) => def.name === property.value)) translators.set(variable, name);
      }
    }
  });
  if (GIVEN.includes(file)) {
    for (const scope of scopes.scopes) {
      const variable = scope.type === "function" && scope.set.get("t");
      if (variable && variable.defs.some((def) => def.type === "Parameter")) translators.set(variable, "t");
    }
  }
  const parents = new Map();
  walk(ast, (node, parent) => parents.set(node, parent));
  const record = (kind, call) => {
    const [first, second] = call.arguments;
    if (kind === "t") {
      const text = literal(first);
      if (text === null) problems.push(`${at(call)}: t()'s text is not a plain literal`);
      else texts.push({ kind, text, line: call.loc.start.line });
    } else {
      const [one, other] = [literal(first), literal(second)];
      if (one === null || other === null) problems.push(`${at(call)}: tn()'s two texts are not plain literals`);
      else texts.push({ kind, one, other, line: call.loc.start.line });
    }
  };
  for (const scope of scopes.scopes) {
    for (const ref of scope.references) {
      const kind = ref.resolved && translators.get(ref.resolved);
      if (!kind) continue;
      const id = ref.identifier;
      const parent = parents.get(id);
      if (ref.init || (parent && parent.type === "Property" && parent.value === id && parents.get(parent).type === "ObjectPattern")) continue;
      if (parent && parent.type === "CallExpression" && parent.callee === id) record(kind, parent);
      else problems.push(`${at(id)}: ${id.name} is used other than called with a literal`);
    }
  }
  // DVI18n.t(...), globalThis.DVI18n.tn(...)
  walk(ast, (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.computed) return;
    const name = node.callee.property.name;
    if ((name === "t" || name === "tn") && /(^|\.)DVI18n$/.test(code.slice(node.callee.object.start, node.callee.object.end))) {
      record(name, node);
    }
  });
  return { texts, problems };
}

const decode = (text, file) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name) => {
    if (name[0] === "#") return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    throw new Error(`${file}: the entity ${all} is not known to test/i18n-texts.js`);
  });
const keyOf = (text) => text.trim().replace(/\s+/g, " ");
const hasLetter = (text) => /\p{L}/u.test(text);

/** The markup's texts as language.js's translate() reads them: elements with translate="no" are left out. */
function markupTexts(file = MARKUP) {
  const code = fs.readFileSync(path.join(ROOT, file), "utf8");
  const match = /export const MARKUP = `([\s\S]*?)`;/.exec(code);
  if (!match) throw new Error(`${file}: no MARKUP`);
  const html = match[1].replace(/\$\{[^}]*\}/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const texts = [];
  const stack = []; // [tag, no]
  const off = () => stack.some(([, no]) => no);
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) {
      const key = keyOf(decode(m[5], file));
      if (hasLetter(key) && !off() && !["script", "style"].includes((stack.at(-1) || [])[0])) texts.push({ kind: "t", text: key });
      continue;
    }
    const [, closing, tag, attributes, selfClosing] = m;
    const name = tag.toLowerCase();
    if (closing) {
      const i = stack.map(([t]) => t).lastIndexOf(name);
      if (i >= 0) stack.length = i;
      continue;
    }
    const no = /\stranslate="no"/.test(attributes);
    if (!no && !off()) {
      for (const a of attributes.matchAll(/\s([\w-]+)="([^"]*)"/g)) {
        if (!ATTRIBUTES.includes(a[1].toLowerCase())) continue;
        const key = keyOf(decode(a[2], file));
        if (hasLetter(key)) texts.push({ kind: "t", text: key });
      }
    }
    if (!VOID.has(name) && !selfClosing) stack.push([name, no]);
  }
  return texts;
}

/** -> { byFile: { file: texts }, problems } of `files` (every source file by default) and the markup. */
function collect(files = listFiles()) {
  const byFile = {};
  const problems = [];
  for (const file of files) {
    const code = fs.readFileSync(path.join(ROOT, file), "utf8");
    const got = textsOfCode(code, file);
    problems.push(...got.problems);
    const texts = file === MARKUP ? [...markupTexts(file), ...got.texts] : got.texts;
    if (texts.length) byFile[file] = texts;
  }
  return { byFile, problems };
}

const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const sameSet = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

/** The plural forms a language needs: those Intl.PluralRules gives a whole number up to 1000, and "other". */
function pluralForms(language) {
  const rules = new Intl.PluralRules(language);
  const forms = new Set(["other"]);
  for (let n = 0; n <= 1000; n++) forms.add(rules.select(n));
  return [...forms].sort();
}

/**
 * What `catalog` (English text -> translation) lacks, has too much of, or has wrong, for the texts `byFile`.
 * extra: whether a text no file has is a problem (a whole catalog) or not (a fragment of some files).
 */
function compare(byFile, catalog, language, { extra = true } = {}) {
  const problems = [];
  const wanted = new Map(); // key -> { kind, other }
  for (const [file, texts] of Object.entries(byFile)) {
    for (const item of texts) {
      const key = item.kind === "t" ? item.text : item.one;
      const had = wanted.get(key);
      if (had && had.kind !== item.kind) problems.push(`${file}: "${key}" is both a t() text and a tn() one`);
      wanted.set(key, { ...item, file });
    }
  }
  const forms = pluralForms(language);
  for (const [key, item] of wanted) {
    if (!Object.hasOwn(catalog, key)) {
      problems.push(`${language} lacks ${JSON.stringify(key)} (${item.file})`);
      continue;
    }
    const value = catalog[key];
    if (item.kind === "t") {
      if (typeof value !== "string") problems.push(`${language}: ${JSON.stringify(key)} must be text`);
      else if (!sameSet(placeholders(value), placeholders(key)))
        problems.push(`${language}: ${JSON.stringify(key)} has placeholders {${placeholders(value)}} for {${placeholders(key)}}`);
      continue;
    }
    if (!value || typeof value !== "object") {
      problems.push(`${language}: ${JSON.stringify(key)} must be its plural forms (${forms.join(", ")})`);
      continue;
    }
    const english = [...placeholders(item.one), ...placeholders(item.other), "n"];
    for (const form of forms) {
      if (typeof value[form] !== "string") problems.push(`${language}: ${JSON.stringify(key)} lacks the form "${form}"`);
    }
    for (const [form, text] of Object.entries(value)) {
      const own = placeholders(text);
      if (!own.every((name) => english.includes(name)))
        problems.push(`${language}: ${JSON.stringify(key)} "${form}" has a placeholder English has not: {${own}}`);
      const needed = placeholders(item.other).filter((name) => name !== "n");
      if (!needed.every((name) => own.includes(name)))
        problems.push(`${language}: ${JSON.stringify(key)} "${form}" leaves out {${needed}}`);
    }
  }
  if (extra) for (const key of Object.keys(catalog)) if (!wanted.has(key)) problems.push(`${language} has ${JSON.stringify(key)}, which no file shows`);
  return problems;
}

/** The catalogs of src/messages/: tag -> messages, as their scripts give them to DVI18n.add. */
function catalogs() {
  const out = {};
  const dir = path.join(ROOT, "src/messages");
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const code = fs.readFileSync(path.join(dir, name), "utf8");
    const DVI18n = { add: (tag, messages) => (out[tag] = messages) };
    new Function("globalThis", code)({ DVI18n });
  }
  return out;
}

module.exports = { collect, compare, catalogs, markupTexts, textsOfCode, pluralForms, listFiles };

if (require.main === module) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : null;
  };
  const files = arg("--files") ? arg("--files").split(",").map((f) => f.trim()).filter(Boolean) : undefined;
  const { byFile, problems } = collect(files);
  const fragment = arg("--fragment");
  if (fragment) {
    const catalog = JSON.parse(fs.readFileSync(fragment, "utf8"));
    problems.push(...compare(byFile, catalog, arg("--language") || "es-419", { extra: false }));
    const wanted = new Set(Object.values(byFile).flat().map((item) => (item.kind === "t" ? item.text : item.one)));
    const unused = Object.keys(catalog).filter((key) => !wanted.has(key));
    if (unused.length) console.log(`not shown by these files (fine if another file shows them): ${JSON.stringify(unused)}`);
    console.log(problems.length ? problems.join("\n") : "fragment OK");
    process.exitCode = problems.length ? 1 : 0;
  } else {
    console.log(JSON.stringify({ byFile, problems }, null, 1));
  }
}
