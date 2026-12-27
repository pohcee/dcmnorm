const { test, expect } = require("./fixtures");
const { surfacePage } = require("./station");
const { ready, withSink } = require("./studies-page");

// session.openStudy(uid) over and over: what a study left is garbage, and is collected.

// Playwright's trace recorder keeps the elements of the pages it took a snapshot of, with their listeners: with a trace the
// first study's viewer is held by it for as long as the page lives.
test.use({ trace: "off" });

// What the page has of everything that costs something while it lives. Counted from the page's first script on.
const COUNT = () => {
  const alive = (window.__alive = { workers: 0, intervals: 0, urls: 0, textures: 0, contexts: 0 });
  const Own = window.Worker;
  window.Worker = class extends Own {
    constructor(...args) {
      super(...args);
      alive.workers += 1;
    }
    terminate() {
      if (!this.ended) alive.workers -= 1;
      this.ended = true;
      super.terminate();
    }
  };
  const { setInterval: set, clearInterval: clear } = window;
  const intervals = new Set();
  window.setInterval = (...args) => {
    const id = set(...args);
    intervals.add(id);
    alive.intervals = intervals.size;
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    alive.intervals = intervals.size;
    clear(id);
  };
  const urls = new Set();
  const { createObjectURL: make, revokeObjectURL: end } = URL;
  URL.createObjectURL = (what) => {
    const url = make.call(URL, what);
    urls.add(url);
    alive.urls = urls.size;
    return url;
  };
  URL.revokeObjectURL = (url) => {
    urls.delete(url);
    alive.urls = urls.size;
    end.call(URL, url);
  };
  // A context that is lost has no textures.
  const of = new Map();
  const tell = () => Object.assign(alive, { contexts: of.size, textures: [...of.values()].reduce((n, set_) => n + set_.size, 0) });
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const gl = getContext.call(this, kind, ...rest);
    if (gl && kind.startsWith("webgl") && !of.has(gl) && !gl.isContextLost()) {
      of.set(gl, new Set());
      tell();
    }
    return gl;
  };
  const gl2 = WebGL2RenderingContext.prototype;
  const { createTexture, deleteTexture, getExtension } = gl2;
  gl2.createTexture = function () {
    const texture = createTexture.call(this);
    if (of.has(this)) of.get(this).add(texture);
    tell();
    return texture;
  };
  gl2.deleteTexture = function (texture) {
    if (of.has(this)) of.get(this).delete(texture);
    tell();
    deleteTexture.call(this, texture);
  };
  gl2.getExtension = function (name) {
    const extension = getExtension.call(this, name);
    if (name !== "WEBGL_lose_context" || !extension) return extension;
    return {
      loseContext: () => {
        of.delete(this);
        tell();
        extension.loseContext();
      },
      restoreContext: () => extension.restoreContext(),
    };
  };
};

test("fifty studies one after the other: nothing grows (the times to the first picture are recorded, not judged)", async ({ page, context }, info) => {
  test.setTimeout(240000);
  await context.addInitScript(COUNT);
  await ready(page, { station: true, options: { later: true } });
  await withSink(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.keys = [];
    for (let i = 0; i < 50; i += 1) {
      s.keys.push(`S${i}`);
      await s.add(`S${i}`, 200 + i, "ABC"[i % 3]);
    }
    s.times = { openStudy: [], mount: [] };
    s.grids = [];
    // Until the first picture is presented.
    s.timed = async (kind, uid, start) => {
      const from = performance.now();
      const session = await start();
      await new Promise((resolve) => {
        const off = session.on("first-image", ({ study }) => study === uid && (off(), resolve()));
      });
      s.times[kind].push(performance.now() - from);
      await new Promise((resolve) => {
        const off = session.on("layout-ready", ({ study }) => study === uid && (off(), resolve()));
      });
    };
    await s.start({ sink: s.sink, stores: { identity: s.identity }, extensions: [{ id: "x", activate({ session }) {
      session.panels.add({ id: "p", title: "P", side: "left", mount: (el) => (el.textContent = "panel"), unmount() {} });
      session.overlay.add({ corner: "bl", text: () => "line" });
    } }] });
  });
  const other = await surfacePage(context, "2");
  const clients = [];
  for (const p of [page, other]) {
    const client = await context.newCDPSession(p);
    await client.send("Performance.enable");
    await client.send("HeapProfiler.enable");
    clients.push(client);
  }
  const nodesOf = async (client) => (await client.send("Performance.getMetrics")).metrics.find((m) => m.name === "Nodes").value;
  // most: the nodes that there may be. Now and then something has 46 more for a moment: what is really held is there at each of ten looks.
  const measure = async (most = Infinity) => {
    const out = {};
    // Until two looks in a row find as many nodes: what the last study had under way holds some of them a moment longer, and
    // what is really held is there at every look.
    for (let last = -1, nodes = null, look = 0; nodes !== last || (nodes >= most && look < 10); look += 1) {
      last = nodes;
      await page.waitForTimeout(700);
      // Both pages are one process: what one of them holds of the other is garbage in the second round.
      for (let n = 0; n < 4; n += 1) for (const client of clients) await client.send("HeapProfiler.collectGarbage");
      // The one count of the process, read twice.
      nodes = Math.max(await nodesOf(clients[0]), await nodesOf(clients[1]));
    }
    for (const [i, client] of clients.entries()) {
      const { metrics } = await client.send("Performance.getMetrics");
      const of = (name) => metrics.find((m) => m.name === name).value;
      out[["page", "window"][i]] = { listeners: of("JSEventListeners"), nodes: of("Nodes"), documents: of("Documents"), heap: of("JSHeapUsedSize") };
    }
    return { ...out, ...(await page.evaluate(() => {
      const s = window.__s;
      return {
        alive: { ...window.__alive },
        windowAlive: { ...window.__station.windows["2"].__alive },
        elements: document.querySelectorAll("*").length,
        held: s.grids.filter((ref) => ref.deref()).length, // the viewers of the studies that were left
        handles: s.storage.opened.size,
        subscriptions: [...s.storage.opened].reduce((n, h) => n + h._listeners.size, 0),
        drafts: Object.values(s.drafts).filter(Boolean).length,
        kept: localStorage.length,
      };
    })) };
  };
  const at = {};
  for (let n = 1; n <= 50; n += 1) {
    await page.evaluate((i) => {
      const s = window.__s;
      const uid = s.uids[s.keys[i]];
      s.grids.push(new WeakRef(DV.viewportGrid));
      if (i % 5 === 0) s.measure([0.3, 0.3], [0.6, 0.6]); // and some work, of which a draft is kept
      return s.timed("openStudy", uid, async () => {
        s.session.openStudy(uid, { ask: false });
        return s.session;
      });
    }, n - 1);
    if (n === 10 || n === 50) at[n] = await measure(at[10] && at[10].page.nodes + 10);
  }
  await page.evaluate(async (root) => {
    const { mount } = await import(`${root}/src/index.js`);
    const s = window.__s;
    for (const key of s.keys.slice(0, 10)) {
      await s.session.close({ ask: false });
      await s.timed("mount", s.uids[key], async () => {
        s.session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.uids[key], station: window.__station.host });
        return s.session;
      });
    }
  }, process.env.DV_UITEST_BASE);
  const times = await page.evaluate(() => Object.fromEntries(Object.entries(window.__s.times).map(([kind, list]) => {
    const sorted = list.slice().sort((a, b) => a - b);
    return [kind, { median: Math.round(sorted[sorted.length >> 1]), p90: Math.round(sorted[Math.floor(sorted.length * 0.9)]), n: list.length }];
  })));
  console.log(JSON.stringify({ at, times }, null, 1));
  await info.attach("fifty-studies.json", { body: JSON.stringify({ at, times }, null, 2), contentType: "application/json" });
  const [ten, fifty] = [at[10], at[50]];
  const exact = ({ alive, windowAlive, held, handles, subscriptions, kept, page: p, window: w }) => ({ alive, windowAlive, held, handles, subscriptions, kept, documents: [p.documents, w.documents] });
  expect(exact(fifty)).toEqual(exact(ten));
  expect(fifty.held).toBe(0); // of those that were left, the first one too
  expect(fifty.drafts).toBe(10); // of the studies that were worked on, one each
  for (const where of ["page", "window"]) {
    for (const what of ["listeners", "nodes"]) expect(fifty[where][what], `${where} ${what}`).toBeLessThan(ten[where][what] + 10);
  }
  // The fake storage keeps what it was asked; a study's own data would be more by far.
  expect(fifty.page.heap - ten.page.heap).toBeLessThan(40 * 100 * 1024);
});
