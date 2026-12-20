// study-views.js: every pane, window and panel is told of a change, whatever became of the others.
const test = require("node:test");
const assert = require("node:assert/strict");
const { eachOne, eachPane } = require("../src/viewer/study-views.js");

// Runs fn and returns what it wrote to the console as errors.
function errorsOf(fn) {
  const { error } = console;
  const said = [];
  console.error = (...args) => said.push(args);
  try {
    fn();
  } finally {
    console.error = error;
  }
  return said;
}

test("a pane without a window, or a destroyed one, is left out; the others are told, with their places", () => {
  const panes = [{ name: "a" }, { name: "gone", _paneWindowGone: () => true }, { name: "destroyed", destroyed: true }, null, { name: "b", _paneWindowGone: () => false }];
  const told = [];
  assert.deepEqual(errorsOf(() => eachPane(panes, "a test", (pane, i) => told.push([pane.name, i]))), []);
  assert.deepEqual(told, [["a", 0], ["b", 4]]);
  eachPane(undefined, "a test", () => assert.fail());
});

test("one that throws keeps none of the others from being told, and the console says which telling it was", () => {
  const told = [];
  const broken = new Error("broken");
  const tell = (one) => {
    if (one === 1) throw broken;
    told.push(one);
  };
  assert.deepEqual(errorsOf(() => eachOne([0, 1, 2], "the layout", tell)), [["[viewer] the layout: one of them failed", broken]]);
  assert.deepEqual(told, [0, 2]);
});

test("one that goes while they are told is no reason to miss the next", () => {
  const list = ["a", "b", "c"];
  const told = [];
  eachOne(list, "a test", (one) => {
    told.push(one);
    list.shift();
  });
  assert.deepEqual(told, ["a", "b", "c"]);
});
