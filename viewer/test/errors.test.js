// The error codes a host can act on have one home, src/errors.js: the contract's table (docs/viewer-host-contract.md
// section 11) and the types say the same.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
// Of files opened from disk, not in the contract (docs/viewer.md "Errors").
const LOCAL_CODES = ["DV_NO_STUDIES", "DV_PROVIDER_FAILED"];
// Between the viewer's own parts: no host gets them.
const INTERNAL = /^DV_(DRAFTS?|VIDEO|FRAMES?|REGISTRATION)_/;

const errors = () => import("../src/errors.js");

test("src/errors.js has every code of the contract's section 11, and no other", async () => {
  const contract = fs.readFileSync(path.join(ROOT, "../docs/viewer-host-contract.md"), "utf8");
  const table = contract.slice(contract.indexOf("\n### Errors"), contract.indexOf("\n### Conformance kit"));
  const codes = [...table.matchAll(/^\| (`DV_.*?) \|/gm)].flatMap((row) => row[1].match(/DV_[A-Z_]+/g));
  assert.ok(codes.length >= 10, `${codes.length} codes in the table`);
  assert.deepEqual([...(await errors()).ERROR_CODES].sort(), codes.sort());
});

test("every DV_ code a script gives is one of them, one of files opened from disk, or internal", async () => {
  const known = new Set([...(await errors()).ERROR_CODES, ...LOCAL_CODES]);
  const unknown = [];
  for (const entry of fs.readdirSync(path.join(ROOT, "src"), { recursive: true })) {
    if (!entry.endsWith(".js")) continue;
    const text = fs.readFileSync(path.join(ROOT, "src", entry), "utf8");
    for (const [, code] of text.matchAll(/code\w*(?:\(|:| ===?)\s*"(DV_[A-Z_]+)"/g))
      if (!known.has(code) && !INTERNAL.test(code)) unknown.push(`${entry}: ${code}`);
  }
  assert.deepEqual(unknown, []);
});

test("the preparer exports what it did, from there", async () => {
  const { WORKERS_UNAVAILABLE } = await errors();
  assert.equal((await import("../src/prepare/runner.js")).WORKERS_UNAVAILABLE, WORKERS_UNAVAILABLE);
  const coded = ["index.js", "prepare/index.js", "prepare/assets.js", "prepare/runner.js", "prepare/can-decode.js"];
  for (const file of coded)
    assert.doesNotMatch(
      fs.readFileSync(path.join(ROOT, "src", file), "utf8").replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ""),
      /"DV_/,
      `${file} names its codes by src/errors.js`,
    );
});
