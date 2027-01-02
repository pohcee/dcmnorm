// A reading protocol as instructions for an agent or a person, in the SKILL.md format: made of the file, so that the words and the
// screens can't drift apart.
const WINDOWS = [["lung", -600, 1500], ["soft tissue", 40, 400], ["bone", 450, 1500], ["brain", 40, 80]];
const line = (text) => String(text).replace(/\s+/g, " ").trim();
const windowText = (window) => {
  const known = window && WINDOWS.find(([, center, width]) => center === window.center && width === window.width);
  return !window ? "" : known ? `, ${known[0]} window` : `, window ${window.center}/${window.width}`;
};

const quoted = (words) => words.map((word) => JSON.stringify(line(word))).join(" or ");
// Which series it is, besides its modality and direction.
function seriesText({ words = [], descriptions = [], sameSeriesAs, sameAsPane }) {
  if (sameSeriesAs !== undefined) return `, the series of pane ${sameSeriesAs + 1}`;
  if (sameAsPane !== undefined) return `, the one like pane ${sameAsPane + 1}`;
  const named = [...words, ...descriptions];
  return named.length ? `, the series with ${quoted(named)} in its description` : "";
}

function paneText(pane, place, marks) {
  const { at, time } = place || {};
  const what = pane.blank ? "empty" : [pane.study === "prior" ? "the prior's" : "", pane.modality || "", pane.view || "images"].filter(Boolean).join(" ");
  const where = at ? `, at ${markText(at.mark, marks)}${at.offsetMm ? ` ${at.offsetMm > 0 ? "+" : ""}${at.offsetMm} mm` : ""}` : "";
  return `${what}${seriesText(pane)}${windowText(pane.look && pane.look.window)}${where}${time === "farthest" ? ", at the time it is farthest from where it is first" : time !== undefined ? `, at ${time}%` : ""}`;
}
const markText = (id, marks) => `the ${line((marks[id] && marks[id].label) || id)}`;

/** The text of SKILL.md. stored: the id that the viewer has it by; one of the reader's own has another than the file's. */
export function toSkill(protocol, { id: stored = protocol.id } = {}) {
  const { id, name, marks = {}, steps, review = { status: "draft" } } = protocol;
  const asked = Object.entries(marks).filter(([, mark]) => mark.else === "ask");
  const text = steps.map((step, n) => {
    const { hang, panes = [], guide = {} } = step;
    const items = [
      `Show ${hang.layout}: ${hang.panes.map((pane, i) => paneText(pane, panes[i], marks)).join("; ")}.`,
      step.needs && step.needs.length ? `Needs: ${step.needs.join(", ")}. Without it, leave the step out and say so.` : "",
      step.outlines === "mark" ? "Show the outline of the first time point." : step.outlines === "all-times" ? "Show the outlines of all time points." : step.outlines === "none" ? "Hide the outlines." : "",
      step.play && step.play.length ? `Play pane ${step.play.map(({ pane }) => pane + 1).join(" and ")}.` : "",
      step.scroll ? `Scroll pane ${step.scroll.pane + 1} from ${step.scroll.mm[0]} to ${step.scroll.mm[1]} mm${step.scroll.mark ? ` around ${markText(step.scroll.mark, marks)}` : ""}.` : "",
      step.ask && step.ask.measure ? `The reader measures (${step.ask.measure})${step.ask.pane === undefined ? "" : ` in pane ${step.ask.pane + 1}`}. Wait for it.` : "",
      step.ask && step.ask.mark ? `The reader points out ${markText(step.ask.mark, marks)}. Wait for it.` : "",
      step.keyImage ? "Keep the image as a key image." : "",
      ...(step.report ? Object.entries(step.report).filter(([part, held]) => part !== "mark" && held).map(([part, held]) => `Report, ${part}: ${JSON.stringify(held)}`) : []),
      step.report ? "Fill a bracket only with what was measured or what the reader said." : "",
      guide.why ? `Why: ${line(guide.why)}` : "",
      ...(guide.sources || []).map((source) => `Source: ${line(source.title)}${source.url ? `, ${source.url}` : ""}`),
    ].filter(Boolean);
    return [`### ${n + 1}. ${line(step.title)}`, ...(guide.say ? ["", line(guide.say)] : []), "", ...items.map((item) => `- ${item}`)].join("\n");
  });
  const status = review.status === "reviewed" ? `Reviewed${review.by ? ` by ${line(review.by)}` : ""}.` : "Draft. Not reviewed by a radiologist.";
  return `---
name: ${id}
description: ${JSON.stringify(`Steps to read a study in the viewer: ${line(name)}. Use when someone asks to read such a study, to go through it, or to learn how.`)}
---

# ${line(name)}

${status} Not for diagnostic use.

With the viewer at hand, \`session.reading.start("${stored}")\` shows the steps and \`session.reading.next()\` moves on. Without it, do each step by hand.
${asked.length ? `\nPlaces that only the reader can point out when nothing in the study is outlined: ${asked.map(([mark]) => markText(mark, marks)).join(", ")}. Ask. Never guess.\n` : ""}
## Steps

${text.join("\n\n")}
`;
}
