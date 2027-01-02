// Takes a reader through the steps of a reading protocol (docs/viewer.md "Reading protocols"). It knows nothing of the page: what the
// steps do is asked of `screen` (screen.js in the viewer, a stand-in in the tests).
//
//   createPlayer({ screen, onChange }) -> { start(protocol, { mode, step, marks }), next(), previous(), goTo(id), resume(), stop(), left(), state() }
//     state()   null when nothing runs, else { protocol: { id, name, status }, mode, status, step, steps, mark }
//       status  "preparing" | "pointing" (the reader shows where `mark` is, then next()) | "reading" | "paused" (the reader went elsewhere)
//       step    { id, title, index, count, guide?, ask?, tool?, scroll?, keyImage?, report?, facts }, index and count among the steps that aren't skipped
//       steps   [{ id, title, skipped: null | "time" | "prior" | "outlines" | the id of a mark that isn't there }]
//     marks: { id: [x, y, z] }, where a mark is, for who knows it already
//     marks()   where they are: { id: { at, from } | null }
//     left()    the panes show something else now that isn't of the step: it waits for resume()
//
//   screen: { facts() -> Promise<{ time, prior }>, find(mark) -> Promise<place | null>, middle() -> point | null, hang(step), place(step, marks),
//     point() (the reader can show a place), pointed() -> point | null, keep() -> what is shown, restore(kept) -> Promise<boolean>, end() }
const MODES = ["reading", "learning"];

/** The marks that a step is about. */
export function marksOf(step) {
  const named = [...(step.panes || []).map((pane) => pane && pane.at && pane.at.mark), step.scroll && step.scroll.mark];
  return [...new Set(named.filter(Boolean))];
}

// "[range]" in a report's text is what the outlines say, where they do; what isn't known stays for the reader.
const filled = (report, facts) => report && Object.fromEntries(Object.entries(report).filter(([key]) => key !== "mark").map(([key, text]) => [key, text.replace(/\[([a-z]+)\]/g, (all, name) => facts[name] ?? all)]));

export function createPlayer({ screen, onChange = () => {} }) {
  let run = null;

  const why = (protocol, step, facts, marks) => {
    for (const need of step.needs || []) {
      if (need === "time" || need === "prior") {
        if (!facts[need]) return need;
      } else if (need === "outlines") {
        const own = marksOf(step).map((id) => marks[id]); // those that the step shows (screen.js)
        const found = (own.length ? own : Object.values(marks)).filter((mark) => mark && mark.from === "structure");
        if (!found.some((mark) => step.outlines !== "all-times" || mark.along)) return need;
      } else if (marks[need] === null && protocol.marks[need].else === "skip") return need;
    }
    return marksOf(step).find((id) => marks[id] === null && protocol.marks[id].else === "skip") || null;
  };

  const tell = () => onChange(state());
  const shown = () => run.steps.filter((one) => !one.skipped);

  function state() {
    if (!run) return null;
    const { protocol, mode, status, steps, at, pointing } = run;
    const step = at < 0 ? null : protocol.steps[at];
    const list = shown();
    const facts = step ? factsOf(step) : {};
    return structuredClone({
      protocol: { id: protocol.id, name: protocol.name, status: protocol.review ? protocol.review.status : null },
      mode,
      status,
      step: step && {
        id: step.id,
        title: step.title,
        index: list.findIndex((one) => one.id === step.id),
        count: list.length,
        guide: step.guide || null,
        ask: step.ask || null,
        tool: step.tool || null,
        scroll: step.scroll || null,
        keyImage: !!step.keyImage,
        report: filled(step.report, facts) || null,
        facts,
      },
      steps,
      mark: pointing ? { id: pointing, label: protocol.marks[pointing].label || pointing } : null,
    });
  }

  // What the outlines say of the mark that a step is about: how far it moves, in mm. Nothing where it could be another one's.
  function factsOf(step) {
    const moving = (step.report && step.report.mark ? [step.report.mark] : marksOf(step)).map((id) => run.marks[id]).filter((one) => one && one.rangeMm != null);
    const mark = moving.length === 1 ? moving[0] : null;
    return mark ? { range: `${mark.rangeMm.toFixed(1)} mm` } : {};
  }

  // Does the work for this turn only: what a later press has overtaken does nothing more.
  async function turn(work) {
    const mine = run;
    const number = ++mine.turn;
    const isOn = () => run === mine && mine.turn === number;
    try {
      await work(isOn);
    } catch (error) {
      if (!isOn()) return;
      console.error("[reading] a step could not be shown:", error);
      mine.status = "paused";
      tell();
    }
  }

  // kept: a step that was seen already is as the reader left it.
  async function show(at, { anew = false } = {}) {
    await turn(async (isOn) => {
      const { protocol, kept, marks } = run;
      const before = run.at;
      if (before >= 0 && before !== at && run.status === "reading") kept.set(before, screen.keep());
      const step = protocol.steps[at];
      Object.assign(run, { at, status: "preparing", pointing: null });
      tell();
      const back = anew ? null : kept.get(at);
      if (back) {
        const isBack = await screen.restore(back, step, marks, isOn);
        if (!isOn()) return;
        if (isBack) {
          run.status = "reading";
          return tell();
        }
      }
      await screen.hang(step);
      if (!isOn()) return;
      await settle(step, isOn);
    });
  }

  // The step hangs: its marks are found, or asked for one after the other, and the panes go to them.
  async function settle(step, isOn) {
    const { marks, protocol } = run;
    for (const id of marksOf(step)) {
      if (marks[id]) continue;
      if (protocol.marks[id].else === "middle") marks[id] = { at: screen.middle(), from: "middle" };
      else if (!(step.ask && step.ask.mark === id)) {
        Object.assign(run, { status: "pointing", pointing: id });
        screen.point(step);
        return tell();
      }
    }
    await screen.place(step, marks, isOn);
    if (!isOn()) return;
    // The step is itself the one that asks where it is.
    if (step.ask && step.ask.mark && (!marks[step.ask.mark] || marks[step.ask.mark].from === "reader")) {
      Object.assign(run, { status: "pointing", pointing: step.ask.mark });
      screen.point(step);
      return tell();
    }
    Object.assign(run, { status: "reading", pointing: null });
    tell();
  }

  async function start(protocol, { mode = "reading", step, marks: given = {} } = {}) {
    if (!MODES.includes(mode)) throw new TypeError(`reading: the mode is one of ${MODES.join(", ")}`);
    if (step !== undefined && !protocol.steps.some((one) => one.id === step)) throw new RangeError(`reading: there is no step "${step}"`);
    if (run) end();
    run = { protocol, mode, status: "preparing", at: -1, turn: 0, marks: {}, kept: new Map(), pointing: null, steps: protocol.steps.map(({ id, title }) => ({ id, title, skipped: null })) };
    tell();
    let first = -1;
    await turn(async (isOn) => {
      const { marks, steps } = run;
      const facts = await screen.facts(protocol);
      if (!isOn()) return;
      for (const [id, mark] of Object.entries(protocol.marks || {})) {
        marks[id] = given[id] ? { at: [...given[id]], from: "given" } : mark.structure ? await screen.find(mark) : null;
        if (!isOn()) return;
      }
      protocol.steps.forEach((one, i) => { steps[i].skipped = why(protocol, one, facts, marks); });
      const from = step === undefined ? 0 : steps.findIndex((one) => one.id === step);
      first = steps.findIndex((one, i) => i >= from && !one.skipped);
      if (first < 0) first = steps.findIndex((one) => !one.skipped);
      if (first < 0) end(); // nothing of it is for this study
    });
    if (first >= 0) await show(first);
    return first >= 0;
  }

  // The next or the previous step that isn't skipped. -> whether there was one; past the last one it is over.
  async function move(by) {
    if (!run || run.at < 0) return false;
    if (by > 0 && run.pointing) return pointed();
    for (let at = run.at + by; at >= 0 && at < run.steps.length; at += by) {
      if (run.steps[at].skipped) continue;
      await show(at);
      return true;
    }
    if (by > 0) end();
    return false;
  }

  async function pointed() {
    const id = run.pointing;
    const point = screen.pointed() || (run.marks[id] && run.marks[id].at);
    if (!point) return false; // it is asked for still
    run.marks[id] = { at: point, from: "reader" };
    run.pointing = null;
    const step = run.protocol.steps[run.at];
    if (step.ask && step.ask.mark === id) {
      run.status = "reading";
      return move(1);
    }
    await turn((isOn) => settle(step, isOn));
    return true;
  }

  async function goTo(id) {
    if (!run) return false;
    const at = run.steps.findIndex((one) => one.id === id);
    if (at < 0) throw new RangeError(`reading: there is no step "${id}"`);
    if (run.steps[at].skipped) return false;
    await show(at, { anew: at === run.at });
    return true;
  }

  function end() {
    if (!run) return;
    run.turn += 1;
    run = null;
    screen.end();
    tell();
  }

  return {
    start,
    next: () => move(1),
    previous: () => move(-1),
    goTo,
    resume: async () => !!run && run.status === "paused" && (await goTo(run.steps[run.at].id)),
    stop: end,
    left() {
      if (!run || !["reading", "pointing"].includes(run.status)) return;
      Object.assign(run, { status: "paused", pointing: null });
      tell();
    },
    marks: () => (run ? run.marks : {}),
    state,
  };
}
