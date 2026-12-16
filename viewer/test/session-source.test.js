const test = require("node:test");
const assert = require("node:assert");
const { sessionSource } = require("../src/viewer/session-source.js");

class Source {
  #calls = 0;
  listeners = [];
  static isInteractiveRequest = () => true;
  get wsReady() {
    return this.#calls >= 0;
  }
  wsRequest(action) {
    this.#calls += 1;
    return Object.assign(
      Promise.resolve().then(() => (action === "bad" ? Promise.reject(new Error("no")) : action)),
      { requestId: this.#calls },
    );
  }
  can(name) {
    return name === "wsi";
  }
  on(event, fn) {
    this.listeners.push(fn);
  }
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a session's source answers as the source does", async () => {
  const own = new Source();
  const { source } = sessionSource(own);
  const request = source.wsRequest("studies.render");
  assert.equal(request.requestId, 1);
  assert.equal(await request, "studies.render");
  await assert.rejects(source.wsRequest("bad"), /no/);
  assert.equal(source.can("wsi"), true);
  assert.equal(source.wsReady, true);
  assert.equal(source.wsRequest, source.wsRequest);
  assert.equal(source.constructor, Source);
  assert.ok(source instanceof Source);
  source.slots = 3;
  assert.equal(own.slots, 3);
  const heard = [];
  source.on("status", (value) => heard.push(value));
  own.listeners[0]("connected");
  assert.deepEqual(heard, ["connected"]);
});

test("a frozen source, as an object or of a class with private fields, is a source like another", async () => {
  const listeners = [];
  const plain = Object.freeze({
    wsReady: true,
    wsRequest: (action) => Promise.resolve(action),
    on: (event, fn) => listeners.push(fn),
  });
  for (const own of [plain, Object.freeze(new Source())]) {
    const { source, release } = sessionSource(own);
    assert.equal(await source.wsRequest("studies.render"), "studies.render");
    assert.equal(source.wsReady, true);
    assert.equal(source.wsRequest, source.wsRequest);
    assert.deepEqual(["on" in source, "wsReady" in source, "nothing" in source], [true, true, false]);
    assert.equal(Object.getPrototypeOf(source), Object.getPrototypeOf(own));
    const heard = [];
    source.on("status", (value) => heard.push(value));
    (own.listeners || listeners)[0]("connected");
    release();
    (own.listeners || listeners)[0]("too late");
    assert.deepEqual(heard, ["connected"]);
  }
});

test("after release nothing of it arrives", async () => {
  const own = new Source();
  const { source, release } = sessionSource(own);
  const came = [];
  for (const action of ["studies.render", "bad"])
    source.wsRequest(action).then(
      () => came.push(action),
      () => came.push(action),
    );
  source.on("status", (value) => came.push(value));
  release();
  source.wsRequest("later").then(() => came.push("later"));
  own.listeners[0]("connected");
  await soon();
  assert.deepEqual(came, []);
});
