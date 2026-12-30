"use strict";
// The list of what a study has beside its images (src/viewer/object-list.js): what is in it, in which order, and how long names are cut. test/ui/object-list.spec.js has the rest.
const test = require("node:test");
const assert = require("node:assert/strict");
const List = require("../src/viewer/object-list.js");

test("a series without images is in the list, any other has a thumbnail", () => {
  const of = (...kinds) => ({ instances: kinds.map((kind) => ({ kind })) });
  assert.deepEqual([of("sr"), of("pr", "pr"), of("kos"), of("image"), of("pdf", "image"), of(), { slide: {}, instances: [{ kind: "sr" }] }, null].map(List.isListed), [true, true, true, false, false, false, false, false]);
});

test("by type, newest first, those without a date last", () => {
  const one = (kind, name, date = "") => ({ kind, name, date });
  const groups = List.groupsOf([one("cad", "c"), one("document", "old", "2026-01-01"), one("document", "none"), one("document", "new", "2026-01-01T08:00"), one("key-images", "k")]);
  assert.deepEqual(groups.map(({ heading, modality, objects }) => [[heading, modality].filter(Boolean).join(" · "), objects.map(({ name }) => name)]), [["Documents", ["new", "old", "none"]], ["Key images · KO", ["k"]], ["CAD results", ["c"]]]);
});

test("the title names what is in the list, in its order", () => {
  const groups = List.groupsOf([{ kind: "presentation-state", name: "p", date: "" }, { kind: "document", name: "d", date: "" }, { kind: "key-images", name: "k", date: "" }]);
  assert.equal(List.titleOf(groups), "Documents, Key images, Presentation states");
  assert.equal(List.titleOf(groups.slice(0, 1), true), "Measurements, Documents");
  assert.equal(List.titleOf([]), "Findings, documents");
});

test("names that start the same keep their ends", () => {
  const long = "Liver window, portal venous phase, all images, reader";
  assert.deepEqual(List.split([`${long} 1`, `${long} 2`, "Lung bases, follow-up of basal atelectasis"]), [
    ["Liver window, portal venous phase, all images,", " reader 1"], ["Liver window, portal venous phase, all images,", " reader 2"], ["Lung bases, follow-up of basal atelectasis", ""],
  ]);
  for (const names of [["same", "same"], ["short a", "short b"], ["x".repeat(40), `${"x".repeat(40)}y`]]) assert.deepEqual(List.split(names).map((parts) => parts.join("")), names);
});

test("what a file says can't become markup", () => {
  const html = List.rowHtml({ kind: "document", sop: "1.2", sops: ["1.2"], study: "1", seriesIndex: 0, name: '<img src=x onerror="a()">', date: "", canShow: false, reason: "<b>" });
  assert.equal(/<img|<b>|"a\(/.test(html), false);
});
