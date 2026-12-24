"use strict";
// The language of the viewer's words (src/viewer/i18n.js) and its catalogs (src/messages/): every t()/tn() text is a
// plain literal, and each catalog has all of them, with the same placeholders and the plural forms of its language.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const DVI18n = require("../src/viewer/i18n.js");
const { collect, compare, catalogs, pluralForms, textsOfCode } = require("./i18n-texts.js");

const ES = {
  "Open a study": "Abrir un estudio",
  "Image {index} of {count}": "Imagen {index} de {count}",
  "{n} image": { one: "{n} imagen", many: "{n} de imágenes", other: "{n} imágenes" },
};

test.afterEach(() => DVI18n.use(null));

test("English is the text itself, with its params; nothing is loaded for it", () => {
  DVI18n.use("en");
  assert.equal(DVI18n.language(), "en");
  assert.equal(DVI18n.translating(), false);
  assert.equal(DVI18n.t("Open a study"), "Open a study");
  assert.equal(DVI18n.t("Image {index} of {count}", { index: 3, count: 40 }), "Image 3 of 40");
  assert.equal(DVI18n.t("Keeps {unknown} as it is", {}), "Keeps {unknown} as it is");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 1), "1 image");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 0), "0 images");
  assert.equal(DVI18n.tn("{n} image in {series}", "{n} images in {series}", 2, { series: "AX" }), "2 images in AX");
});

test("a catalog is found by its tag or its language; unknown and English tags are English", () => {
  DVI18n.add("es-419", ES);
  for (const tag of ["es-419", "ES-419", "es", "es-MX", "es_AR"]) {
    assert.equal(DVI18n.use(tag), "es-419", tag);
    assert.equal(DVI18n.t("Open a study"), "Abrir un estudio", tag);
  }
  for (const tag of ["en", "en-GB", "fr", "", "  ", null, undefined, 42, "not a tag at all"]) {
    assert.equal(DVI18n.use(tag), "en", String(tag));
    assert.equal(DVI18n.t("Open a study"), "Open a study", String(tag));
  }
});

test("a missing translation is English; placeholders are filled in the translation", () => {
  DVI18n.add("es-419", ES);
  DVI18n.use("es-MX");
  assert.equal(DVI18n.t("Not in the catalog"), "Not in the catalog");
  assert.equal(DVI18n.t("Image {index} of {count}", { index: 2, count: 9 }), "Imagen 2 de 9");
});

test("tn takes the form of the language's plural rules, and English's when it has none", () => {
  DVI18n.add("es-419", ES);
  DVI18n.use("es-419");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 1), "1 imagen");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 5), "5 imágenes");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 0), "0 imágenes");
  assert.equal(DVI18n.tn("{n} series", "{n} series", 2), "2 series");
});

test("the host's messages come before the catalog's, also for English and for a language without a catalog", () => {
  DVI18n.add("es-419", ES);
  DVI18n.use("es-419", { "Open a study": "Abra un estudio", "{n} image": { one: "una", other: "{n}" } });
  assert.equal(DVI18n.t("Open a study"), "Abra un estudio");
  assert.equal(DVI18n.t("Image {index} of {count}", { index: 1, count: 2 }), "Imagen 1 de 2");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 1), "una");
  DVI18n.use("en", { "Open a study": "Open one" });
  assert.equal(DVI18n.translating(), true);
  assert.equal(DVI18n.t("Open a study"), "Open one");
  assert.equal(DVI18n.use("fr", { "{n} image": { one: "{n} image", other: "{n} images (fr)" } }), "fr");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 1.5), "1.5 image"); // French: one for 0 to < 2
  assert.equal(DVI18n.t("Open a study"), "Open a study");
});

test("a message that is blank, no text, or of another kind than the catalog's leaves the catalog's or English", () => {
  DVI18n.add("es-419", ES);
  DVI18n.use("es-419", {
    "Open a study": 42, "Image {index} of {count}": { other: "x" }, "{n} image": "imagen",
    Refused: "", Blank: "  ", "{n} pane": { one: "", other: "" }, "{n} tile": { one: " ", other: "{n} mosaicos" },
  });
  assert.equal(DVI18n.t("Open a study"), "Abrir un estudio");
  assert.equal(DVI18n.t("Image {index} of {count}", { index: 1, count: 2 }), "Imagen 1 de 2");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 1), "1 imagen");
  assert.equal(DVI18n.t("Refused"), "Refused");
  assert.equal(DVI18n.t("Blank"), "Blank");
  assert.equal(DVI18n.tn("{n} pane", "{n} panes", 2), "2 panes");
  assert.equal(DVI18n.tn("{n} tile", "{n} tiles", 1), "1 mosaicos");
});

test("a blank translation turns no refusal of another patient's study off", () => {
  const { isSamePatient, studyRefusal } = require("../src/viewer/hanging-protocol.js");
  const patient = (id) => ({ PatientID: id, PatientBirthDate: "19600101" });
  DVI18n.use("en", { "another Patient ID": "", "Not shown: this may be a different patient ({problem})": "" });
  assert.equal(isSamePatient(patient("A"), patient("B")), false);
  const study = (uid, id) => ({ studyInstanceUID: uid, metadata: patient(id) });
  assert.notEqual(studyRefusal(null, study("1", "A"), study("2", "B")), "");
  assert.notEqual(studyRefusal({ samePatient: () => false }, study("1", "A"), study("2", "B")), "");
});

test("the check finds every translator call, and refuses a text that is no literal", () => {
  const code = `(function () {
    const { t, tn: count } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
    function f(t2) { return t("Plain") + count("{n} one", "{n} others", 3) + t(\`Template\`); }
    const g = (name) => t(name);
    const h = { t: (x) => x }; h.t(dynamic); // another t
    globalThis.DVI18n.t("Member");
    const bad = t;
  })();`;
  const { texts, problems: found } = textsOfCode(code, "a.js");
  const problems = found.sort();
  assert.deepEqual(
    texts.map((item) => item.text || `${item.one}|${item.other}`).sort(),
    ["Member", "Plain", "Template", "{n} one|{n} others"],
  );
  assert.equal(problems.length, 2);
  assert.match(problems[0], /a\.js:4: t\(\)'s text is not a plain literal/);
  assert.match(problems[1], /a\.js:7: t is used other than called/);
});

test("the check compares placeholders and plural forms", () => {
  const byFile = { "a.js": [{ kind: "t", text: "Hi {name}" }, { kind: "tn", one: "{n} pane", other: "{n} panes" }] };
  assert.deepEqual(compare(byFile, { "Hi {name}": "Hola {name}", "{n} pane": { one: "{n} panel", many: "{n} de paneles", other: "{n} paneles" } }, "es-419"), []);
  const problems = compare(byFile, { "Hi {name}": "Hola {nombre}", "{n} pane": { one: "{n} panel" }, Extra: "Más" }, "es-419");
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.deepEqual(pluralForms("es-419"), ["one", "other"]);
});

test("every t()/tn() text of the viewer is a plain literal", () => {
  const { problems } = collect();
  assert.deepEqual(problems, []);
});

test("each catalog has every text the viewer shows, with the same placeholders and its plural forms", () => {
  const { byFile } = collect();
  const all = catalogs();
  assert.ok(all["es-419"], "the Spanish (Latin America) catalog");
  for (const [tag, messages] of Object.entries(all)) assert.deepEqual(compare(byFile, messages, tag), [], tag);
});

test("every catalog is a language of shell/language.js, as a file it names", () => {
  const code = fs.readFileSync(path.join(__dirname, "../src/shell/language.js"), "utf8");
  const listed = Object.fromEntries([...code.matchAll(/^\s+"([\w-]+)": "\.\.\/messages\/([\w-]+\.js)",$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(listed).sort(), Object.keys(catalogs()).sort());
  for (const [tag, file] of Object.entries(listed)) assert.equal(file, `${tag}.js`);
});

test("another window speaks as the one that owns it", () => {
  DVI18n.add("es-419", ES);
  DVI18n.use("es-419");
  const shared = DVI18n.share();
  DVI18n.use(null);
  assert.equal(DVI18n.t("Open a study"), "Open a study");
  DVI18n.adopt(shared);
  assert.equal(DVI18n.language(), "es-419");
  assert.equal(DVI18n.t("Open a study"), "Abrir un estudio");
  assert.equal(DVI18n.tn("{n} image", "{n} images", 2), "2 imágenes");
  DVI18n.adopt(null); // nothing to take: as it was
  assert.equal(DVI18n.language(), "es-419");
});
