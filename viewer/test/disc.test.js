// The patient disc a page is on (src/viewer/open-shell.js): where it is, what the reader is told to choose, and whether
// what was chosen is it.
const test = require("node:test");
const assert = require("node:assert/strict");
const { disc } = require("../src/viewer/open-shell.js");

const content = { v: 1, discId: "disc-1", fileSetId: "SET", volumeId: "VOLUME", studies: [] };

test("where the disc is: the drive, or the folder above that of the disc's script", () => {
  const { location } = disc;
  assert.deepEqual(location("file:///D:/VIEWER/VIEWER.HTM"), { drive: "D:" });
  assert.deepEqual(location("file:///Volumes/A%20DISC/VIEWER/VIEWER.HTM?x#y"), { folder: "A DISC" });
  assert.deepEqual(location("file:///Volumes/DISC/OTHER/INDEX.HTM"), {});
  assert.deepEqual(location("file:///VIEWER/INDEX.HTM"), {});
  assert.deepEqual(location("file:///Volumes/DISC/APP/V1/INDEX.HTM", "app/v1/D.JS"), { folder: "DISC" });
  assert.deepEqual(location("file:///Volumes/DISC/VIEWER/INDEX.HTM", "APP/D.JS"), {});
  assert.deepEqual(location("file:///Volumes/DISC/INDEX.HTM", "D.JS"), { folder: "DISC" });
});

test("what to choose: the host's label is the drive's, or the disc's where nothing else names it", () => {
  const { prompt } = disc;
  assert.equal(prompt(content, { drive: "D:" }), "Choose drive D: (dcmnorm images)");
  assert.equal(prompt(content, { drive: "D:" }, "Images of A"), "Choose drive D: (Images of A)");
  assert.equal(prompt(content, {}, "Images of A"), "Choose the disc VOLUME");
  assert.equal(prompt({ ...content, volumeId: "" }, {}, "Images of A"), "Choose the disc Images of A");
});

// A folder as the directory picker gives it: { name: text | folder }.
const folder = (tree) => {
  const find = async (name, isFile) => {
    if (!(name in tree) || (typeof tree[name] === "string") !== isFile) throw new Error("NotFoundError");
    return tree[name];
  };
  return {
    getFileHandle: (name) => find(name, true).then((text) => ({ getFile: async () => new Blob([text]) })),
    getDirectoryHandle: (name) => find(name, false).then(folder),
  };
};

test("whether the chosen folder is the disc: by its script, wherever the host says that is", async () => {
  const script = (id) => `window.DV_DISC_CONTENT = ${JSON.stringify({ ...content, discId: id })};\n`;
  const check = (tree, at) => disc.checkChoice({ files: folder(tree) }, content, at);
  assert.equal(await check({ VIEWER: { "DISC.JS": script("disc-1") } }), "match");
  assert.equal(await check({ VIEWER: { "DISC.JS": script("disc-2") } }), "other");
  assert.equal(await check({ APP: { V1: { "D.JS": script("disc-1") } } }, "APP/V1/D.JS"), "match");
  assert.equal(await check({ APP: { V1: { "D.JS": script("disc-2") } } }, "APP/V1/D.JS"), "other");
  assert.equal(await check({ "D.JS": script("disc-1") }, "D.JS"), "match");
  assert.equal(await check({ APP: { V1: { "D.JS": script("disc-2") } } }), "unknown");
  const listed = { files: [new Blob([script("disc-1")])], paths: ["DISC/app/d.js"] };
  assert.equal(await disc.checkChoice(listed, content, "APP/D.JS"), "match");
});
