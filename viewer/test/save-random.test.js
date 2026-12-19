// Two and three windows of one person, on one study and one draft, with their work at random: measurements, key images
// and the report added, changed, deleted and taken back; saves that are stored, refused or queued and answered later;
// the study read again, windows closed and opened, the clock put forward and back. A model knows of each version what
// it was made from, and so what must be there at the end: nothing unsaved or saved is lost, nothing is there twice,
// nothing that was replaced or deleted comes back. The seed is in every message. DV_SAVE_SEEDS=from-to runs others.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("./save-kit.js");
const { SER, SOP, tick, markerOfObj, recordsOfObj, kiRef } = K;

// Those that found a fault each before it was mended, and the first few.
const SEEDS = [1, 2, 3, 4, 5, 6, 8, 12, 14, 20, 44, 48, 50, 51, 65, 67, 73, 75, 87, 120, 145, 147, 160, 163, 195, 6111, 6441, 6784];
const [FROM, TO] = (process.env.DV_SAVE_SEEDS || "").split("-").map(Number);
const STEPS = 22;
const TRACE = !!process.env.DV_SAVE_TRACE;

let F, R;
test.before(async () => {
  ({ F } = await K.load());
  R = await import("../src/testing/random.js");
});

// The clock and the UIDs are the seed's, so that a run can be played again.
async function inWorld(random, fn) {
  const RealDate = globalThis.Date;
  const clock = { now: RealDate.UTC(2026, 4, 5, 8), off: 0 };
  const now = () => (clock.now += 7) + clock.off;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(now());
    }
    static now() {
      return now();
    }
  };
  const real = globalThis.crypto.getRandomValues;
  globalThis.crypto.getRandomValues = (list) => {
    for (let i = 0; i < list.length; i += 1) list[i] = random.int(256);
    return list;
  };
  try {
    return await fn(clock);
  } finally {
    globalThis.Date = RealDate;
    globalThis.crypto.getRandomValues = real;
  }
}

/**
 * What each thing (a measurement, a key image, the report) went through: nodes {name, says, from: the nodes it was made
 * from, gone}. A node that nothing was made from is one that counts.
 */
function createModel() {
  const nodes = [];
  const made = (n) => nodes.some((m) => m.from.includes(n));
  const before = (n, all = new Set()) => {
    for (const m of n.from) if (!all.has(m)) before(m, all.add(m));
    return all;
  };
  const of = (name, says) => nodes.filter((n) => n.name === name && n.says === says && !n.gone);
  return {
    nodes,
    make(name, says, from, gone = false) {
      const n = { name, says, from: [...new Set(from)], gone };
      nodes.push(n);
      return n;
    },
    newest: (name, says) => of(name, says).at(-1) || null,
    // "there" | "over" (changed or deleted since) | "either": it was said more than once, by windows that don't know of
    // each other, or is only over by something that was.
    state(name, says) {
      const all = of(name, says);
      const last = all.filter((n) => !all.some((m) => m !== n && before(m).has(n)));
      const over = (n) => nodes.some((m) => m.from.includes(n) && (m.gone || of(name, m.says).length === 1));
      const states = new Set(last.map((n) => (over(n) ? "over" : made(n) ? "either" : "there")));
      // Said again: what was made of it before counts too, but for what led to the last one.
      const led = new Set(last.flatMap((n) => [n, ...before(n)]));
      if (all.length > 1 && all.some((n) => !last.includes(n) && nodes.some((m) => m.from.includes(n) && !led.has(m))))
        return "either";
      return states.size === 1 ? [...states][0] : "either";
    },
    deleted: (name, says) =>
      of(name, says).some((n) => nodes.some((m) => m.gone && (m.from.includes(n) || before(m).has(n)))),
    made,
    before,
    names: () => [...new Set(nodes.map((n) => n.name))],
    says: (name) => [...new Set(nodes.filter((n) => n.name === name && !n.gone).map((n) => n.says))],
  };
}

const rootOf = (id) => String(id).replace(/~.*$/, "");
const says = (r) => String(r.points[1][0]);
const BOTH = "\n\n";

async function play(seed) {
  const random = R.seeded(seed);
  const trace = [];
  const note = (text) => {
    trace.push(text);
    if (TRACE) console.log(`${seed}: ${text}`);
  };
  await inWorld(random, async (clock) => {
    const { shared, sinkFor } = K.sharedDrafts();
    const locks = K.fakeLocks(shared);
    const model = createModel();
    const study = []; // the stored objects
    const pending = []; // queued: {o, sink}
    const windows = [];
    const all = []; // sinks, for what is said of an object later
    let next = 0;
    const unsure = new Set(); // key images
    const toldSeveral = new Set(); // SOP Instance UIDs of key image objects that a window has told the reader of
    const context = () => `seed ${seed}\n  ${trace.join("\n  ")}\n`;

    const built = new Map(); // what is sent again from a draft is its bytes only
    const whole = (o) => {
      if (!built.has(o.sopInstanceUid)) built.set(o.sopInstanceUid, o);
      return built.get(o.sopInstanceUid);
    };
    const store = (o) => {
      if (!study.includes(o)) study.push(o);
      // A report is replaced only by one that knew it.
      const marker = markerOfObj(o);
      if (marker.set === "sr") {
        const record = recordsOfObj(o);
        const mine = model.newest("report", record.findings);
        for (const sop of marker.supersedes) {
          const old = study.find((x) => x.sopInstanceUid === sop);
          if (!old || markerOfObj(old).set !== "sr") continue;
          const text = recordsOfObj(old).findings;
          const olds = model.nodes.filter((n) => n.name === "report" && n.says === text);
          assert.ok(
            text === record.findings || olds.some((n) => model.before(mine).has(n)),
            `${context()}a report "${text}" was replaced by "${record.findings}", written without it`,
          );
        }
      }
    };

    async function open(opts = {}) {
      const sink = K.queueSink();
      const drafts = opts.drafts === false ? K.fakeSink() : sinkFor();
      sink.loadDraft = drafts.loadDraft;
      sink.saveDraft = drafts.saveDraft;
      let mode = { refuse: 0, queue: 0 };
      sink.mode = (m) => (mode = m);
      sink.store = async (given) => {
        const objects = given.map(whole);
        const out = { stored: [], queued: [], failed: [] };
        sink.sent = objects;
        for (const o of objects) {
          if (random.chance(mode.refuse)) out.failed.push({ sopInstanceUid: o.sopInstanceUid, error: "refused" });
          else if (random.chance(mode.queue)) {
            out.queued.push(o.sopInstanceUid);
            if (!pending.some((p) => p.o.sopInstanceUid === o.sopInstanceUid)) pending.push({ o });
          } else {
            out.stored.push(o.sopInstanceUid);
            store(o);
          }
        }
        return out;
      };
      const v = await K.withParts({ sink, locks, preload: study.slice(), debounceMs: 2 ** 30, ...opts });
      await tick(1);
      const w = {
        v,
        sink,
        name: opts.name || String.fromCharCode(97 + (next++ % 26)),
        knows: new Map(),
        deleted: [],
        report: null,
        has: new Set(study),
        edited: false,
        seenStatus: 0,
      };
      all.push(sink);
      if (!opts.name) windows.push(w);
      look(w);
      return w;
    }

    const marks = (w) => w.v.store.list({ studyUid: F.STUDY_A1 });
    const keys = (w) => w.v.ki.items().map((r) => r.sop);
    const others = (w) => (typeof w.v.report.others === "function" ? w.v.report.others() : []);

    // What the window shows now: the node of each version is the newest that says so, unless the window had one
    // already.
    function look(w) {
      const now = new Map();
      const add = (name, what) => {
        const key = `${name}\n${what}`;
        now.set(key, w.knows.get(key) || model.newest(name, what));
      };
      for (const r of marks(w)) add(rootOf(r.id), says(r));
      for (const sop of keys(w)) add(sop, "key");
      if (w.v.view.findings) add("report", w.v.view.findings);
      for (const o of others(w)) add("report", o.findings);
      w.knows = now;
      for (; w.seenStatus < w.v.status.length; w.seenStatus += 1) {
        if (/saves of your key images/i.test(w.v.status[w.seenStatus]))
          for (const o of w.has) toldSeveral.add(o.sopInstanceUid);
      }
    }
    const at = (w, name, what) => w.knows.get(`${name}\n${what}`) || null;
    const set = (w, node) => w.knows.set(`${node.name}\n${node.says}`, node);

    async function reread(w) {
      const news = study.filter((o) => !w.has.has(o));
      for (const o of news) w.has.add(o);
      await w.v.source.addObjects(news);
      await w.v.studyStore.reloadStudyMetadata();
      await tick(2);
    }
    // A host's own reload (the viewer asks for it when the draft says that another window has saved) gives it what is
    // stored by then.
    const alive = () => windows.filter((w) => !w.closed);

    const SPOTS = [
      ["ct1", "ct"],
      ["ct2", "ct"],
      ["mr", "mr"],
    ];
    const STEPSOF = [
      [
        4,
        "add a mark",
        (w) => {
          if (model.names().filter((n) => /^m/.test(n)).length >= 3) return "";
          const id = `m${next++}`;
          const to = String(10 + next++);
          const [sop, series] = random.pick(SPOTS);
          w.v.add({
            id,
            sop: SOP()[sop],
            series: SER()[series],
            points: [
              [1, 1],
              [Number(to), 3],
            ],
          });
          set(w, model.make(id, to, []));
          return `${id}@${to}`;
        },
      ],
      [
        6,
        "change a mark",
        (w) => {
          const r = random.pick(marks(w));
          if (!r) return "";
          const to = String(10 + next++);
          const was = says(r);
          const from = at(w, rootOf(r.id), was);
          w.v.store.update(r.id, {
            points: [
              [1, 1],
              [Number(to), 3],
            ],
          });
          set(w, model.make(rootOf(r.id), to, [from]));
          return `${r.id}@${was} -> ${to}`;
        },
      ],
      [
        3,
        "delete a mark",
        (w) => {
          const r = random.pick(marks(w));
          if (!r) return "";
          const from = at(w, rootOf(r.id), says(r));
          w.deleted.push({ record: { ...r, gsps: null }, node: model.make(rootOf(r.id), says(r), [from], true) });
          w.v.store.remove(r.id);
          return `${r.id}@${says(r)}`;
        },
      ],
      [
        1,
        "take a deletion back",
        (w) => {
          const one = w.deleted.pop();
          if (!one || marks(w).some((r) => r.id === one.record.id)) return "";
          const { versionOf: _, again: __, ...record } = one.record; // eslint-disable-line no-unused-vars
          w.v.store.add(record);
          set(w, model.make(rootOf(record.id), says(record), [one.node]));
          return `${record.id}@${says(record)}`;
        },
      ],
      [
        3,
        "key image",
        (w) => {
          const [spot, series] = random.pick(SPOTS);
          const sop = SOP()[spot];
          const items = w.v.ki.items();
          const on = !items.some((r) => r.sop === sop);
          w.v.ki.setItems(on ? [...items, kiRef(sop, SER()[series])] : items.filter((r) => r.sop !== sop));
          if (on) {
            // Deleted by another window, which this one may not know: the same key image is one, so it may be taken for
            // that one.
            if (model.nodes.some((n) => n.name === sop && n.gone) && !(w.unkeyed && w.unkeyed[sop])) unsure.add(sop);
            set(w, model.make(sop, "key", w.unkeyed && w.unkeyed[sop] ? [w.unkeyed[sop]] : []));
          } else w.unkeyed = { ...w.unkeyed, [sop]: model.make(sop, "key", [at(w, sop, "key")], true) };
          return `${on ? "+" : "-"}${spot}`;
        },
      ],
      [
        3,
        "write the report",
        (w) => {
          const was = w.v.view.findings;
          const text = `text ${next++}`;
          const from = was ? [at(w, "report", was)] : [];
          w.v.view.findings = text;
          w.v.SS.changed();
          w.edited = true;
          set(w, model.make("report", text, from));
          return `"${was}" -> "${text}"`;
        },
      ],
      [
        2,
        "choose a report text",
        (w) => {
          const other = random.pick(others(w));
          if (!other) return "";
          const how = random.pick(["take", "keep", "join"]);
          const mine = w.v.view.findings;
          const from = [at(w, "report", mine), at(w, "report", other.findings)].filter(Boolean);
          w.v.report.choose(other.key, how);
          w.edited = true;
          set(w, model.make("report", w.v.view.findings, from));
          if (how === "join")
            assert.ok(
              [mine, other.findings].every((t) => w.v.view.findings.includes(t)),
              context(),
            );
          return `${how} "${other.findings}" over "${mine}" -> "${w.v.view.findings.replace(BOTH, " / ")}"`;
        },
      ],
      [
        7,
        "save",
        async (w) => {
          const kind = random.pick(["", "", "refused", "queued", "both"]);
          w.sink.mode({ refuse: /refused|both/.test(kind) ? 0.5 : 0, queue: /queued|both/.test(kind) ? 0.6 : 0 });
          w.sink.sent = [];
          const before = new Set(built.keys());
          const only = random.chance(0.15) ? ["report"] : null;
          await w.v.SS.save(only ? { only } : {});
          const sent = w.sink.sent;
          w.sink.mode({ refuse: 0, queue: 0 });
          for (const o of study) if (sent.includes(o)) w.has.add(o);
          // (What was sent once is sent again, whoever wrote it.)
          const reports = sent
            .filter((o) => markerOfObj(o).set === "sr" && !before.has(o.sopInstanceUid))
            .map((o) => recordsOfObj(o).findings);
          assert.ok(
            only || w.edited || !reports.length,
            `${context()}${w.name} saved a report that wasn't written there: ${reports}`,
          );
          return `${only ? "the report only " : ""}${sent.map((o) => `${what(o)} ${pending.some((p) => p.o === o) ? "queued" : study.includes(o) ? "stored" : "refused"}`).join("; ")}`;
        },
      ],
      [
        3,
        "answers",
        async () => {
          const said = pending.splice(0, 1 + random.int(3));
          for (const { o } of said) {
            const ok = random.chance(0.7);
            if (ok) store(o);
            for (const sink of all) sink.tell(o.sopInstanceUid, ok ? "stored" : "failed", ok ? undefined : "refused");
          }
          await tick(8);
          return said.map(({ o }) => `${what(o)} ${study.includes(o) ? "stored" : "failed"}`).join("; ");
        },
      ],
      [
        4,
        "read the study again",
        async (w) => {
          await reread(w);
          return " ";
        },
      ],
      [
        3,
        "write the draft",
        async (w) => {
          await w.v.SS.flushDraft();
          return " ";
        },
      ],
      [
        2,
        "clock",
        () => {
          clock.off = random.pick([0, 0, 300e3, -300e3, 3600e3, -3600e3]);
          return `${clock.off / 1000} s`;
        },
      ],
      [
        3,
        "close",
        async (w) => {
          if (windows.filter((x) => !x.closed).length < 2 && random.chance(0.5)) return "";
          await close(w);
          return " ";
        },
      ],
    ];
    const what = (o) => {
      const m = markerOfObj(o);
      if (m.empty) return `${m.set.split(":")[0]} (none)`;
      if (m.set === "kos")
        return `kos ${JSON.stringify(o.dataset["0040A730"] ? (JSON.stringify(o.dataset).match(/1\.2\.826\.0\.1\.3680043\.10\.1512\.1\.\d\.\d"/g) || []).length : 0)}`;
      const r = recordsOfObj(o);
      return r.measurements
        ? `gsps ${r.measurements.map((x) => `${x.id}@${says(x)}`).join(",")}`
        : `sr "${r.findings}"`;
    };

    async function close(w) {
      await w.v.SS.flushDraft();
      look(w);
      w.closed = true;
      w.v.close();
      windows.splice(windows.indexOf(w), 1);
      await tick(1);
    }

    // Every second seed has measurements only.
    const steps = seed % 2 ? STEPSOF.filter(([, name]) => !/key image|report/.test(name)) : STEPSOF;
    const total = steps.reduce((n, [weight]) => n + weight, 0);
    const step = () => {
      let n = random.int(total);
      return steps.find(([weight]) => (n -= weight) < 0);
    };
    await open();
    for (let i = 0; i < STEPS; i += 1) {
      if (!alive().length || (alive().length < 3 && random.chance(0.2))) {
        const w = await open();
        note(`${w.name} opens: ${shown(w)}`);
      }
      const w = random.pick(alive());
      look(w);
      const [, name, run] = step();
      const did = await run(w);
      if (did) note(`${w.name}: ${name} ${did.trim()}`);
      for (const x of alive()) if (random.chance(0.6)) await x.v.SS.flushDraft();
      for (const x of alive()) look(x);
    }
    function shown(w) {
      return [
        ...marks(w).map((r) => `${r.id}@${says(r)}${r.again ? " again" : ""}`),
        ...keys(w).map((k) => `key ${k.slice(-4)}`),
        JSON.stringify(w.v.view.findings),
        ...others(w).map((o) => `beside "${o.findings}"`),
      ].join(", ");
    }

    // All of it comes to rest: what was queued arrives, and every window is closed.
    if (random.chance(0.5)) for (const x of alive()) await close(x);
    for (const { o } of pending.splice(0)) {
      store(o);
      for (const sink of all) sink.tell(o.sopInstanceUid, "stored");
    }
    await tick(8);
    for (const x of alive()) await close(x);
    clock.off = 0;

    const after = await open({ name: "afterwards" });
    check(after, "opened again");
    const sorted = (w) => shown(w).split(", ").sort();
    const before = sorted(after);
    await after.v.SS.flushDraft();
    after.v.close();
    await tick(1);
    function check(w, when) {
      note(`${when}: ${shown(w)}`);
      const list = marks(w);
      for (const name of model.names().filter((n) => /^m/.test(n))) {
        const here = list.filter((r) => rootOf(r.id) === name);
        const said = here.map(says);
        assert.equal(new Set(said).size, said.length, `${context()}${name} is there twice with the same content`);
        for (const one of model.says(name)) {
          const state = model.state(name, one);
          const r = here.find((x) => says(x) === one);
          if (state === "there") assert.ok(r, `${context()}${name}@${one} is lost`);
          if (state === "over" && r) {
            assert.ok(
              r.again && model.deleted(name, one),
              `${context()}${name}@${one} was ${model.deleted(name, one) ? "deleted" : "replaced"} and is back`,
            );
            assert.ok(
              w.v.status.some((t) => /you deleted/.test(t)),
              `${context()}nothing says that ${name}@${one} is shown again`,
            );
          }
        }
      }
      for (const sop of Object.values(SOP())) {
        const state = unsure.has(sop) ? "either" : model.state(sop, "key");
        const here = keys(w).includes(sop);
        if (state === "there" && !here) assert.ok(inAnother(sop), `${context()}key image ${sop.slice(-4)} is lost`);
        if (state === "over" && here)
          assert.ok(
            w.v.status.some((t) => /you deleted/.test(t)),
            `${context()}key image ${sop.slice(-4)} was deleted and is back`,
          );
      }
      const texts = [w.v.view.findings, ...others(w).map((o) => o.findings)].filter(Boolean);
      // (With other measurements in it a text is another report.)
      const whole = [
        ...(w.v.view.findings
          ? [JSON.stringify([w.v.view.findings, w.v.view.fields().measurementIds.slice().sort()])]
          : []),
        ...others(w).map((o) => JSON.stringify([o.findings, o.measurementIds.slice().sort()])),
      ];
      assert.equal(new Set(whole).size, whole.length, `${context()}a report text is there twice`);
      for (const one of model.says("report")) {
        const state = model.state("report", one);
        if (state === "there") assert.ok(texts.includes(one), `${context()}the report text "${one}" is lost`);
        // With other measurements in it than this window had, a saved text is another one.
        const ticks =
          model.names().some((n) => /^m/.test(n)) &&
          study.some((o) => markerOfObj(o).set === "sr" && recordsOfObj(o).findings === one);
        if (state === "over" && !ticks)
          assert.ok(!texts.includes(one), `${context()}the report text "${one}" was replaced and is back`);
      }
    }
    // Of several key image objects that don't know of each other the newest is shown, and the reader is told.
    function inAnother(sop) {
      return study.some(
        (o) =>
          markerOfObj(o).set === "kos" &&
          JSON.stringify(o.dataset).includes(`"${sop}"`) &&
          toldSeveral.has(o.sopInstanceUid),
      );
    }

    // Saved: the same for another reader, and for this one without the draft.
    const last = await open();
    look(last);
    assert.deepEqual(sorted(last), before, `${context()}opened once more, it is another`);
    for (const o of others(last)) {
      const from = [last.v.view.findings, o.findings].map((t) => model.newest("report", t)).filter(Boolean);
      last.v.report.choose(o.key, "keep");
      model.make("report", last.v.view.findings, from);
    }
    for (const r of marks(last).filter((x) => x.again)) last.v.store.remove(r.id);
    await last.v.SS.save();
    if (last.v.SS.state().dirty.report) await last.v.SS.save({ only: ["report"] });
    note(`saved: ${shown(last)}`);
    assert.deepEqual(
      last.v.SS.state().dirty,
      { measurements: 0, keyImages: false, report: false },
      `${context()}${last.v.status.slice(-2).join(" | ")}`,
    );
    const want = {
      marks: marks(last)
        .map((r) => `${rootOf(r.id)}@${says(r)}`)
        .sort(),
      keys: keys(last).sort(),
      text: last.v.view.findings,
    };
    for (const n of model.nodes)
      if (/^m/.test(n.name) && !n.gone && model.state(n.name, n.says) === "there")
        assert.ok(want.marks.includes(`${n.name}@${n.says}`), `${context()}${n.name}@${n.says} is lost by the save`);
    last.v.close();
    for (const opts of [{ drafts: false }, {}, { drafts: false, identity: { current: () => ({ name: "Bo" }) } }]) {
      const w = await open({ name: opts.identity ? "another reader" : "without the draft", ...opts });
      note(`${w.name}: ${shown(w)}`);
      assert.deepEqual(
        marks(w)
          .map((r) => `${rootOf(r.id)}@${says(r)}`)
          .sort(),
        want.marks,
        context(),
      );
      if (!opts.identity)
        assert.deepEqual(
          { keys: keys(w).sort(), text: w.v.view.findings, beside: others(w).length },
          { keys: want.keys, text: want.text, beside: 0 },
          context(),
        );
      w.v.close();
    }
  });
}

const seeds = FROM ? Array.from({ length: TO - FROM + 1 }, (_, i) => FROM + i) : SEEDS;
for (const seed of seeds) test(`work in several windows comes together, seed ${seed}`, () => play(seed));
