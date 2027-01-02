// What a recording of how someone used the viewer comes to (docs/viewer.md "How a reader uses the viewer"). No DOM.
//
//   summaryOf(events, ms) -> {
//     ms, activeMs                       from start to stop, and without the breaks: nothing done for 30 seconds
//     keys: { command: n }               by key
//     controls: { control: n }           by mouse, pen or finger
//     tools: { tool: ms }                how long each tool was the active pane's
//     layouts: { layout: n }, panes: n   layouts chosen, and how often the reader went to another pane
//     scroll: { steps, turns }           wheel steps, and how often the direction changed
//     drags: { tool: n }
//     travelPx, outsidePx                the way of the mouse, and that part of it off the images
//     repeats: [{ of, most, times }]     the same key or control three times or more in a row: the longest run, and how many runs
//     steps: [{ step, ms, keys, controls, scroll, travelPx }]   by step of a reading protocol, in the order they were first shown
//   }
const BREAK_MS = 30000;
const RUN = 3;

const add = (to, key, n = 1) => { to[key] = (to[key] || 0) + n; };

export function summaryOf(events, ms) {
  const out = { ms, activeMs: 0, keys: {}, controls: {}, tools: {}, layouts: {}, panes: 0, scroll: { steps: 0, turns: 0 }, drags: {}, travelPx: 0, outsidePx: 0, repeats: [], steps: [] };
  const steps = new Map();
  const runs = new Map();
  let [last, tool, toolSince, step, stepSince, run, turn] = [0, null, 0, null, 0, null, 0];
  const stepOf = (id) => {
    if (!steps.has(id)) steps.set(id, { step: id, ms: 0, keys: 0, controls: 0, scroll: 0, travelPx: 0 });
    return steps.get(id);
  };
  const endRun = () => {
    if (run && run.n >= RUN) {
      const known = runs.get(run.of) || { of: run.of, most: 0, times: 0 };
      runs.set(run.of, { of: run.of, most: Math.max(known.most, run.n), times: known.times + 1 });
    }
    run = null;
  };
  const again = (of) => {
    if (run && run.of === of) run.n += 1;
    else {
      endRun();
      run = { of, n: 1 };
    }
  };
  for (const event of events) {
    const end = event.ms + (event.lasted || 0);
    out.activeMs += Math.min(Math.max(0, event.ms - last), BREAK_MS) + Math.max(0, end - Math.max(event.ms, last));
    last = Math.max(last, end);
    const here = step === null ? null : stepOf(step);
    switch (event.kind) {
      case "key":
        add(out.keys, event.command);
        again(event.command);
        if (here) here.keys += 1;
        break;
      case "control":
        add(out.controls, event.control);
        again(event.control);
        if (here) here.controls += 1;
        break;
      case "tool":
        if (tool) add(out.tools, tool, event.ms - toolSince);
        [tool, toolSince] = [event.tool, event.ms];
        break;
      case "layout": add(out.layouts, event.layout); break;
      case "pane": out.panes += 1; break;
      case "scroll": {
        const way = Math.sign(event.steps);
        out.scroll.steps += Math.abs(event.steps);
        if (way && turn && way !== turn) out.scroll.turns += 1;
        turn = way || turn;
        if (here) here.scroll += Math.abs(event.steps);
        endRun();
        break;
      }
      case "drag":
        add(out.drags, event.tool);
        endRun();
        break;
      case "travel":
        out.travelPx += event.px;
        out.outsidePx += event.outsidePx;
        if (here) here.travelPx += event.px;
        break;
      case "step":
        if (here) here.ms += event.ms - stepSince;
        [step, stepSince] = [event.step, event.ms];
        if (step !== null) stepOf(step);
        break;
      default:
    }
  }
  endRun();
  out.activeMs += Math.min(Math.max(0, ms - last), BREAK_MS);
  if (tool) add(out.tools, tool, ms - toolSince);
  if (step !== null) stepOf(step).ms += ms - stepSince;
  out.repeats = [...runs.values()].sort((a, b) => b.most * b.times - a.most * a.times);
  out.steps = [...steps.values()];
  return out;
}
