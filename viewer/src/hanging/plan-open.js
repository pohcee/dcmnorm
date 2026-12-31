// planOpen (docs/viewer-host-contract.md section 6): what the viewer will need for a study, without a viewer. It hangs
// with the viewer's own rules (planSections, as HangingController does) over the viewer's own series list
// (buildSeriesList), and lists the series by the viewer's own loading order (withinStudyPriority and nextSeriesIndex,
// as StudyStore does).
// The order of a study, in three parts:
//   1. one image of each series: the panes' in pane order ("interactive"), then the others as the series panel lists
//      them ("thumbnail"). A multi-frame image gives its first frame.
//   2. the rest: the panes' series ("visible"), the series a reader opens next ("next"), then the others, nearest to
//      the one on screen first ("background"). Instances go by InstanceNumber.
//   3. FOR PROCESSING images ("background"): not meant to be read, so after everything else, unless one is on screen.
// `priority` is what the item is for; the list is the order. Objects drawn from their header alone (SR, KOS,
// presentation states, registrations) aren't in it.
import VC from "../core/viewer-core/index.js";
import { flatHeader, seriesInstances } from "./header.js";
import { hanging, series as seriesRules } from "./rules.js";

const PANE_ROLES = new Set(["primary", "viewer"]);
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value : []);
const isRaw = (value) => hanging.isForProcessing({ presentationIntent: value });

// A study as the viewer holds it once loaded: { studyInstanceUID, metadata, seriesList }, with `known`
// (SeriesInstanceUID -> whether every instance is among the headers) and `rawSops`. null without headers.
// isComplete(uid): whether the host says that every instance of the study is among them.
function loadStudy(studyUid, headers, isComplete) {
  const usable = listOf(headers).filter(isObject);
  if (usable.length === 0) return null;
  const rows = usable.map((dicom) => ({ metadata: flatHeader(dicom), count: seriesInstances(dicom) }));
  // The viewer's row order, whatever order the host gives them in.
  rows.sort((a, b) => (`${a.metadata.SOPInstanceUID}.dcm` < `${b.metadata.SOPInstanceUID}.dcm` ? -1 : 1));
  const metadata = VC.buildStudyMetadata(studyUid || rows[0].metadata.StudyInstanceUID, rows);
  const seriesList = seriesRules.buildSeriesList(metadata);
  const complete = isComplete(metadata.StudyInstanceUID);

  const given = new Map(); // SeriesInstanceUID -> { headers, count }
  for (const { metadata: row, count } of rows) {
    const uid = String(row.SeriesInstanceUID);
    const seen = given.get(uid) || { headers: 0, count: null };
    given.set(uid, { headers: seen.headers + 1, count: Math.max(seen.count || 0, count || 0) || null });
  }
  // One header for each series: a sample of each, not the study. Then one slice of a CT stands for a stack.
  const sampled = !complete && [...given.values()].every((s) => s.headers === 1);
  for (const series of seriesList) {
    const { headers: have, count } = given.get(String(series.seriesInstanceUID)) || {};
    if (
      !have ||
      series.virtual ||
      series.slide ||
      series.imageCount !== series.instances.length ||
      series.imageCount === 0
    )
      continue;
    const more = !complete && (count ? count > have : sampled);
    if (!more) continue;
    if (count) series.imageCount = count;
    if (have === 1 && seriesRules.getFrameCountForInstance(series.instances[0]) === 1)
      series.parallelStack = hasSliceGeometry(metadata, series);
  }
  return {
    studyInstanceUID: metadata.StudyInstanceUID,
    metadata,
    seriesList,
    known: new Map([...given].map(([uid, s]) => [uid, complete || (s.count != null && s.headers >= s.count)])),
    rawSops: new Set(
      rows.filter((row) => isRaw(row.metadata.PresentationIntentType)).map((row) => row.metadata.SOPInstanceUID),
    ),
  };
}

function hasSliceGeometry(metadata, series) {
  const row = metadata.series.find((s) => s.SeriesInstanceUID === series.seriesInstanceUID).instances[0];
  const numbers = (value) => seriesRules.splitDicomMultiValue(value).length;
  return numbers(row.ImageOrientationPatient) >= 6 && numbers(row.ImagePositionPatient) >= 3;
}

// What has to be read to show a series, the instance it opens on first: its images, or its PDFs.
function instancesToRead(series) {
  const { slide } = series;
  if (slide)
    return [...new Set([slide.thumbnail, ...[...slide.levels].reverse(), slide.overview, slide.label].filter(Boolean))];
  const images = seriesRules.getSeriesImageInstances(series);
  return images.length ? images : seriesRules.getSeriesPdfInstances(series);
}

// The order of one study. shown: its series on screen, in the order their panes are filled. lead: the one the rest are
// nearest to. withNext: its next series goes ahead of the others. whole: false leaves out the rest of what isn't on
// screen.
function studyOrder(entry, { shown, lead, withNext, whole }) {
  const all = entry.seriesList
    .map((series, index) => ({ series, index, read: instancesToRead(series) }))
    .filter((s) => s.read.length);
  const byIndex = new Map(all.map((s) => [s.index, s]));
  const onScreen = new Set(shown);
  const raw = all.filter((s) => !onScreen.has(s.index) && hanging.isForProcessing(s.series));
  const rawIndexes = new Set(raw.map((s) => s.index));
  const panes = shown.map((index) => byIndex.get(index)).filter(Boolean);
  const others = all.filter((s) => !onScreen.has(s.index) && !rawIndexes.has(s.index));

  const lastPart = new Map(all.map((s) => [s.series.seriesInstanceUID, s.series])); // a split series is several entries

  const first = ({ series, read }, priority) => {
    const frames = series.slide ? 1 : seriesRules.getFrameCountForInstance(read[0]);
    return { sop: read[0].sopInstanceUID, ...(frames > 1 ? { frames: [0, 1] } : {}), priority };
  };
  const rawImages = []; // those of a series that isn't raw itself
  const rest = ({ series, read }, priority) => {
    const uid = series.seriesInstanceUID;
    const multiFrame = !series.slide && seriesRules.getFrameCountForInstance(read[0]) > 1;
    const items = (multiFrame ? read : read.slice(1)).map((instance) => ({ sop: instance.sopInstanceUID, priority }));
    // Instances there was no header for can only be named by their series.
    const remaining = !entry.known.get(String(uid)) && lastPart.get(uid) === series ? [{ series: uid, priority }] : [];
    const isRawItem = (item) => entry.rawSops.has(item.sop);
    if (hanging.isForProcessing(series) || !items.some(isRawItem)) return [...items, ...remaining];
    rawImages.push(...[...items.filter(isRawItem), ...remaining].map((item) => ({ ...item, priority: "background" })));
    return items.filter((item) => !isRawItem(item));
  };

  const order = [...panes.map((s) => first(s, "interactive")), ...others.map((s) => first(s, "thumbnail"))];
  order.push(...panes.flatMap((s) => rest(s, "visible")));
  if (whole) {
    const next = withNext
      ? seriesRules.nextSeriesIndex(entry.seriesList, lead, (index) => onScreen.has(index) || rawIndexes.has(index))
      : -1;
    const place = { selection: { seriesIndex: lead, imageIndex: 0, frameIndex: 0 }, visibleSeries: shown };
    const priority = (s) =>
      s.index === next
        ? -1
        : seriesRules.withinStudyPriority({ seriesIndex: s.index, imageIndex: 0, frameIndex: 0 }, place);
    const sorted = others
      .map((s) => [priority(s), s])
      .sort((a, b) => a[0] - b[0])
      .map(([, s]) => s);
    order.push(...sorted.flatMap((s) => rest(s, s.index === next ? "next" : "background")));
  }
  order.push(...rawImages, ...raw.map((s) => first(s, "background")));
  if (whole) order.push(...raw.flatMap((s) => rest(s, "background")));
  return order;
}

/**
 * What the viewer will show of a study and its priors, and in which order it needs it.
 * current: { summary, headers }: DICOM JSON, one per series is enough.
 * candidates: summaries of the patient's other studies, all of them: which of them are hung depends on the protocol.
 * priorHeaders: study UID -> headers. protocols: the organisation's and the reader's (the built-ins are always there).
 * complete: UIDs of the studies whose every instance is among the headers given; their items are all instances.
 * searching: whether the patient's other studies are still looked up, so that `candidates` may not be all. The panes for a
 * prior are then kept for it; without it a prior that isn't among them isn't there.
 * incomplete: UIDs of the studies of which not every series is among the headers yet: a pane that names its series waits
 * for it. Without it all series of a study with headers are known.
 * station: { screens: [{ role }] }, the ones that show images being "primary" and "viewer"; none is one screen.
 * -> { priors, order, priorOrder, volumes }: volumes, by study, the series that a pane shows in MPR or 3D (Series Instance
 * UIDs, in pane order), whose volume is worth preparing (the preparer's plan option `volumes`).
 */
export function planOpen({ current, candidates, priorHeaders, protocols, station, complete, searching = false, incomplete } = {}) {
  const { summary: given, headers } = current || {};
  const isComplete = (uid) => listOf(complete).includes(uid);
  const isAllKnown = (uid) => !listOf(incomplete).includes(uid);
  const entry = loadStudy(given && given.studyInstanceUID, headers, isComplete);
  // With headers, the viewer's own summary of them and nothing else: it knows no other when it opens the study.
  const summary = entry ? hanging.studySummary(entry) : { ...given, description: given && given.studyDescription };
  const nothing = { priors: [], order: [], priorOrder: {}, volumes: {} };
  if (entry && entry.seriesList.length === 0) return nothing;

  let related = listOf(candidates);
  const screens = listOf(station && station.screens).filter((screen) => screen && PANE_ROLES.has(screen.role)).length;
  const studyOf = (e) => ({ studyUid: e.studyInstanceUID, seriesList: e.seriesList });
  const read = new Map(); // study UID -> loadStudy's answer: several protocols are tried on the same ones
  const studyByUid = (uid) => {
    if (!read.has(uid)) read.set(uid, loadStudy(uid, (priorHeaders || {})[uid], isComplete));
    return read.get(uid);
  };

  // The viewer looks at a prior's headers before it hangs it: one that they show to be of something else isn't, and the next one is
  // looked at. -> the studies for the protocol's roles, by what the headers given say of them.
  const learned = new Set();
  const companionsOf = (protocol) => {
    const companions = hanging.companionsOf(protocol, summary, related);
    for (const { studyInstanceUID: uid } of companions.filter(Boolean)) {
      const study = learned.has(uid) || !isAllKnown(uid) ? null : studyByUid(uid);
      if (!study || !study.seriesList.length || (entry && !hanging.isSamePatient(entry.metadata, study.metadata))) continue;
      learned.add(uid);
      related = related.map((row) => (row && row.studyInstanceUID === uid ? { ...row, fromHeaders: hanging.studySummary(study) } : row));
      return companionsOf(protocol);
    }
    return companions;
  };

  // What a protocol hangs. Its other studies, by the role that its panes name them by: of one that says which studies it needs
  // they may be older or newer, and several.
  const hang = (chosen) => {
    const { protocol } = hanging.bindProtocol(chosen, summary, related);
    const companions = companionsOf(protocol);
    const others = new Map();
    for (const role of hanging.HP_ROLES.slice(1)) {
      const row = companions[hanging.HP_ROLES.indexOf(role)];
      const uid = row ? row.studyInstanceUID : null;
      let study = uid ? studyByUid(uid) : null;
      const isKnown = !!study;
      // As the viewer does once it has the prior's metadata: only as provably the same patient.
      if (study && entry && (study.seriesList.length === 0 || !hanging.isSamePatient(entry.metadata, study.metadata))) study = null;
      // awaited: chosen by its summary; its series aren't known.
      others.set(role, { uid, study, awaited: !!uid && (!isKnown || !entry) });
    }
    const planned = (role) => {
      const { uid, study, awaited } = others.get(role);
      // None found yet: more may be known of the open study than its series here say, and then there is one.
      return awaited || (!uid && (searching || !isAllKnown(summary.studyInstanceUID))) ? "pending" : study && studyOf(study);
    };
    const known = Object.fromEntries([...others].map(([role, { uid }]) => [role, !uid || isAllKnown(uid)]));
    const { fit, plan, sections } = hanging.planSections({
      protocol,
      sectionCount: Math.max(1, screens),
      currentOnMain: true, // as when the viewer picks the protocol by itself
      current: entry ? studyOf(entry) : { studyUid: summary.studyInstanceUID, seriesList: [] },
      prior: planned("prior"),
      others: { third: planned("third"), fourth: planned("fourth") },
      complete: { current: isAllKnown(summary.studyInstanceUID), ...known },
    });
    return { others, fit, plan, sections };
  };
  // Without the study's series nothing says which panes they fill.
  const choose = () => (entry
    ? hanging.chooseProtocol(summary, listOf(protocols), related, hang, isAllKnown(summary.studyInstanceUID))
    : hanging.selectProtocol(summary, listOf(protocols), related));
  let hangs;
  let known;
  do {
    known = learned.size;
    hangs = hang(choose());
  } while (learned.size > known); // a protocol for several studies may have lost one of them
  const { others, fit, sections } = hangs;
  const isShown = (role) => sections.flat().some((a) => a.study === role || (a.fuse && a.fuse.study === role));
  const hung = hanging.rolesHung(fit.protocol).filter((role) => others.get(role).awaited || (others.get(role).study && isShown(role)));
  const priors = hung.map((role) => others.get(role).uid);
  const priorOrder = Object.fromEntries(priors.map((uid) => [uid, []]));
  if (!entry) return { priors, order: [], priorOrder, volumes: {} };

  // Cells in pane order, the main screen's first, each with whether its pane is for another study: those are filled last,
  // once that study is known (or known to be missing, when a prior's take a series of the current study).
  const cells = sections.flatMap((assignments, s) =>
    assignments.map((assignment, i) => {
      const pane = fit.protocol.panes[fit.sections[s].panes[i]];
      return { assignment, late: !!pane && !!pane.study && pane.study !== "current" };
    }),
  );
  const shownOf = (study) => {
    const all = [...cells.filter((c) => !c.late), ...cells.filter((c) => c.late)].map((c) => c.assignment);
    const mine = all.filter((a) => a.study === study && Number.isInteger(a.seriesIndex));
    const over = all.filter((a) => a.fuse && !a.fuse.pending && (a.fuse.study || a.study) === study);
    return [...new Set([...mine.map((a) => a.seriesIndex), ...over.map((a) => a.fuse.seriesIndex)])];
  };
  // A study that is only an overlay is led by that.
  const leadOf = (study) => {
    const cell = cells.find((c) => c.assignment.study === study && Number.isInteger(c.assignment.seriesIndex));
    return cell ? cell.assignment.seriesIndex : (shownOf(study)[0] ?? -1);
  };
  // The first pane is the active one, and what comes next follows its study.
  const leads = !cells.length || !cells[0].assignment.study || cells[0].assignment.study === "current";
  const order = studyOrder(entry, { shown: shownOf("current"), lead: leadOf("current"), withNext: leads, whole: true });
  const loaded = hung.filter((role) => !others.get(role).awaited);
  for (const role of loaded) {
    const { uid, study } = others.get(role);
    priorOrder[uid] = studyOrder(study, { shown: shownOf(role), lead: leadOf(role), withNext: false, whole: false });
  }
  const studies = { current: entry, ...Object.fromEntries(loaded.map((role) => [role, others.get(role).study])) };
  return { priors, order, priorOrder, volumes: volumesOf(cells, studies) };
}

// The series that a pane shows in MPR or 3D, by study: what a host prepares the volume of (the preparer's `volumes`).
function volumesOf(cells, studies) {
  const out = {};
  for (const { assignment } of cells) {
    const study = studies[assignment.study];
    const series = assignment.view && study ? study.seriesList[assignment.seriesIndex] : null;
    if (!series || series.slide) continue;
    const list = (out[study.studyInstanceUID] = out[study.studyInstanceUID] || []);
    if (!list.includes(series.seriesInstanceUID)) list.push(series.seriesInstanceUID);
  }
  return out;
}
