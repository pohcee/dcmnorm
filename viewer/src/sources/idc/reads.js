// Studies of the Imaging Data Commons with a reading protocol that plays by itself on them: "Watch a read" over the search (idc({ reads: true })), and
// ?idc=<StudyInstanceUID>&read=<protocol> of the page. They are public and de-identified; what is said of them is the protocol's, no finding.
import "../../viewer/i18n.js";
import { BUILTIN } from "../../reading/builtin.js";

const { t, tn } = globalThis.DVI18n;

export const READS = Object.freeze([
  { protocol: "4d-lung-ct", study: "1.3.6.1.4.1.14519.5.2.1.6834.5010.300895057088920888884721386157", hasOutlines: true },
  { protocol: "chest-x-ray-two-views", study: "1.3.6.1.4.1.14519.5.2.1.7009.2403.529963923928060036856359234709" },
]);

/** How they are listed: [{ study, protocol, name, about: [text] }] */
export const readsListed = () => READS.flatMap(({ protocol, study }) => {
  const made = BUILTIN.find((one) => one.id === protocol);
  return made ? [{ study, protocol, name: made.name, about: [made.match.modalities.join(", "), tn("{n} step", "{n} steps", made.steps.length), t("plays by itself"), made.review.status === "draft" ? t("Draft") : ""] }] : [];
});

const WAIT_MS = 20000;
const LOOK_MS = 200;
const SETTLED_MS = 1500;

// What the steps need comes after the first images: the series that make a scan over time, and the outlines.
async function isThere(session, protocol, hasOutlines) {
  let last = { count: 0, since: Date.now() };
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, LOOK_MS))) {
    const found = session.reading.list().find((one) => one.id === protocol);
    const count = session.segmentations.list().length; // one for each phase, one after the other
    if (count !== last.count) last = { count, since: Date.now() };
    if (found && found.fits && (!hasOutlines || (count && Date.now() - last.since > SETTLED_MS))) return;
  }
}

/** Plays it on the study that the session has open. -> whether it runs. What goes wrong is the console's: the study is open all the same. */
export async function playRead(session, protocol) {
  try {
    const { opened } = session;
    const { studyUid } = (await opened) || {};
    await isThere(session, protocol, READS.some((one) => one.protocol === protocol && one.study === studyUid && one.hasOutlines));
    if (session.opened !== opened) return false; // another study was opened meanwhile
    return await session.reading.start(protocol, { mode: "learning", autoplay: true });
  } catch (error) {
    console.warn(`The read could not be played: ${error.message}`);
    return false;
  }
}
