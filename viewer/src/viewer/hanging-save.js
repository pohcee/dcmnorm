/**
 * What is on screen, as a protocol that fits other studies too: the studies it needs, the shortest rule that finds each
 * pane's series, and the settings that mean the same in another patient. Pure: no DOM, nothing kept between calls.
 * HangingController.screenForSave gives the screen, the Save dialog (hanging-dialogs.js) shows and changes the draft.
 *
 *   screen: {
 *     open                 the uid of the open study
 *     studies              [{ uid, seriesList, summary }], the open one and every other one on screen
 *     related              the patient's studies, as DV.selectPrior takes them
 *     layout, screens?     as in a protocol
 *     priors?              which priors count in the protocol that is hung, as in a protocol
 *     link                 whether Link is on
 *     panes                in order, every cell: { blank: true, screen? }, { absent: a protocol's pane, screen? } for a prior that
 *                          this patient hasn't, or { studyUid, seriesIndex, view?, preset?, camera?,
 *                          display?, look?, linked?, fuse?: { studyUid, seriesIndex, look? }, leftOut?: [codes], screen? }
 *   }
 *   draftOf(screen) -> { roles, rules, panes, notes }: a draft to look at and change.
 *     roles    { current, prior, third?, fourth?, paired }: the uid of the study that the protocol's panes for each show;
 *              paired: the protocol says which studies it needs (not where the other one is only the latest prior)
 *     rules    one { modalities, bodyParts, descriptions } or { prior } per study
 *     panes    per cell { on, isBlank, study, choices, choice, withLook, look, ... }
 *   protocolOf(draft, { name, scope, auto, emptyPanes, priors }) -> the protocol, for a store; emptyPanes: "keep" alone is written
 *   replay(draft, protocol) -> per cell "" or what would be there instead, for a person
 *   describe(draft, i) -> one line of plain words; noteOf(draft, i) -> "" or what the reader should know of the rule
 */
(function (DV) {
const rules = typeof require === "function" && typeof module !== "undefined" ? require("./hanging-protocol.js") : DV.hangingRules;
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

const MATCH_KEYS = ["modalities", "bodyParts", "descriptions"];
// Of a description, besides words of letters: names of MR sequences and stains that tell two series apart.
const SHORT_NAMES = /^(t[12]w?|pdw?|dwi|adc|[23]d|cd\d{1,3}|ki67|her2|p\d{2})$/;

const lower = (value) => rules.hpText(value).toLowerCase();

// Whether a word of a description may go into a protocol: no number, date, filler, and nothing of the patient.
function isSafeWord(word, forbidden) {
  if (rules.HP_MONTH_WORDS.has(word) || rules.HP_FILLER_WORDS.has(word) || forbidden.has(word)) return false;
  return /^[a-z]{3,}$/.test(word) || SHORT_NAMES.test(word);
}

// The clues of a series' description that may be stored: its words, the same as whole words ("corrected" is in "uncorrected"
// too), then each two of them that stand together, as they are written.
function wordsOf(series, forbidden) {
  const text = lower(series.seriesDescription) || lower(series.protocolName);
  const tokens = [...text.matchAll(/[a-z0-9]+/g)].map((m) => ({ word: m[0], at: m.index, end: m.index + m[0].length }));
  const safe = tokens.map((token) => isSafeWord(token.word, forbidden));
  const single = tokens.filter((_, i) => safe[i]).map((token) => token.word);
  const pairs = tokens.slice(1).map((token, i) => (safe[i] && safe[i + 1] ? text.slice(tokens[i].at, token.end) : null)).filter(Boolean);
  return { single: [...new Set(single)], pairs: [...new Set(pairs)] };
}

function clueWords(series, forbidden) {
  const { single, pairs } = wordsOf(series, forbidden);
  return [...single.map((word) => ({ descriptions: [word] })), ...single.map((word) => ({ words: [word] })), ...pairs.map((pair) => ({ descriptions: [pair] }))];
}

/**
 * The rules that find series `index` of `list`, the shortest first: modality, then its plane, its image type and words of
 * its description, each only where it leaves fewer series. among: the indexes to tell it from, in the order the planner
 * goes through them. -> [{ selector, count }]: count is how many series fit; the last is the narrowest there is.
 */
function selectorsFor(list, index, among, forbidden = new Set()) {
  const series = list[index];
  const fits = (selector) => among.filter((i) => rules.hpSelectorMatches(selector, list[i], rules.classifySeries(list[i]).plane));
  const base = {};
  const modality = rules.hpCodeValue(series.modality);
  if (modality) base.modality = modality;
  // Which breast and which view a mammogram is of is never only a clue.
  const laterality = rules.hpText(series.laterality).toUpperCase();
  if (laterality === "L" || laterality === "R") base.laterality = laterality;
  const viewPosition = rules.hpCodeValue(series.viewPosition);
  if (viewPosition) base.viewPosition = viewPosition;

  const out = [];
  let selector = base;
  let left = fits(base);
  const take = (next) => {
    selector = next;
    left = fits(next);
    out.push({ selector, count: left.length });
  };
  take(base);
  // Of several clues of a kind the one that leaves the fewest, and of two as good the first.
  const narrow = (candidates) => {
    if (left.length <= 1) return;
    let best = null;
    for (const candidate of candidates) {
      const next = { ...selector, ...candidate };
      const count = fits(next).length;
      if (count < left.length && (!best || count < best.count)) best = { next, count };
    }
    if (best) take(best.next);
  };
  const plane = rules.classifySeries(series).plane;
  if (plane) narrow([{ plane }]);
  narrow(rules.hpImageTypeTokens(series).filter((token) => rules.hpCodeValue(token) && !forbidden.has(token.toLowerCase())).map((token) => ({ imageTypes: [token] })));
  narrow(clueWords(series, forbidden));
  // Still several: the place among them.
  return out.map((choice) => {
    const place = fits(choice.selector).indexOf(index);
    return place > 0 ? { ...choice, selector: { ...choice.selector, rank: place } } : choice;
  });
}

const diagnosticOf = (list) => rules.rankDiagnosticSeries(list).filter((i) => rules.classifySeries(list[i]).diagnostic);
const isStack = (series) => rules.hpIsStack(series);

const forbiddenOf = (study) => rules.hpForbiddenWords(study.summary || {});

// What a study is told by: every modality of it that is read, and with withParts what it is of.
function studyRule(summary, withParts) {
  const modalities = [...new Set(rules.hpModalities((summary || {}).modalities).map(rules.hpCodeValue)
    .filter((m) => m && !rules.HP_NON_DIAGNOSTIC_MODALITIES.has(m)))];
  const bodyParts = withParts ? [...new Set(rules.hpValues((summary || {}).bodyParts).map(rules.hpCodeValue).filter(Boolean))] : [];
  return { modalities, bodyParts, descriptions: [] };
}

const daysOf = (summary) => {
  const [, y, m, d] = /^(\d{4})(\d{2})(\d{2})/.exec(String(summary.studyDate || "")) || [];
  return y ? Date.UTC(y, m - 1, d) / 86400000 : NaN;
};

// Which study on screen has which role in the protocol, and the rule for each. The open study and those like it on screen are
// one study to open, the newest of them, and its priors; any other is another kind of study. With more than a protocol can
// have, those with the fewest panes have no role.
function rolesOf(screen) {
  const counts = new Map();
  for (const pane of screen.panes) {
    if (pane.blank || pane.absent) continue;
    counts.set(pane.studyUid, (counts.get(pane.studyUid) || 0) + 1);
    if (pane.fuse && !counts.has(pane.fuse.studyUid)) counts.set(pane.fuse.studyUid, 0);
  }
  counts.delete(screen.open);
  const others = [...counts].sort((a, b) => b[1] - a[1]).map(([uid]) => uid).slice(0, rules.HP_MAX_STUDIES - 1);
  const summaryOf = (uid) => screen.studies.find((s) => s.uid === uid).summary;
  const isPriorOf = (uid, of) => uid !== of && !!rules.selectPrior(summaryOf(of), [summaryOf(uid)], screen.priors);
  const alike = [screen.open, ...others.filter((uid) => isPriorOf(uid, screen.open) || isPriorOf(screen.open, uid))];
  const current = alike.find((uid) => alike.every((other) => other === uid || isPriorOf(other, uid))) || screen.open;
  const all = rules.selectPriors(summaryOf(current), screen.related.filter((row) => row.studyInstanceUID !== current), screen.priors).map((row) => row.studyInstanceUID);
  // By their place among all the priors that the patient has; one that isn't among them (replay says so) as the next.
  const priors = alike.filter((uid) => isPriorOf(uid, current)).map((uid) => ({ uid, place: all.indexOf(uid) }))
    .sort((a, b) => (a.place < 0) - (b.place < 0) || a.place - b.place);
  const priorRules = priors.map(({ place }, i) => {
    if (place > 0 && place === all.length - 1) return { prior: "oldest" };
    return { prior: Math.min(place < 0 ? i + 1 : place + 1, rules.HP_MAX_PRIOR) };
  });
  // Of two that fit one rule the closest in date is taken first.
  const far = (uid) => Math.abs(daysOf(summaryOf(uid)) - daysOf(summaryOf(current))) || 0;
  const kinds = others.concat(current === screen.open ? [] : [screen.open]).filter((uid) => uid !== current && !priors.some((p) => p.uid === uid)).sort((a, b) => far(a) - far(b));
  const roles = { current, prior: null };
  [...priors.map((p) => p.uid), ...kinds].forEach((uid, i) => { roles[rules.HP_ROLES[i + 1]] = uid; });
  // The latest prior alone is what any protocol with a "prior" pane has.
  const isPlain = !kinds.length && (!priors.length || (priors.length === 1 && priorRules[0].prior === 1));
  const own = studyRule(summaryOf(current), !kinds.length);
  roles.paired = !isPlain;
  return { roles, rules: isPlain ? [own] : [own, ...priorRules, ...kinds.map((uid) => studyRule(summaryOf(uid), false))] };
}

function draftOf(screen) {
  const { roles, rules: studyRules } = rolesOf(screen);
  const roleOf = (uid) => rules.HP_ROLES.find((role) => roles[role] === uid) || null;
  const studyOf = (uid) => screen.studies.find((s) => s.uid === uid);
  const notes = [];
  const panes = screen.panes.map((pane, i) => {
    if (pane.absent) return { source: pane, screen: pane.screen, study: pane.absent.study, isAbsent: true, isBlank: false, on: true, choices: [], choice: 0, withLook: true, leftOut: [] };
    const study = pane.blank ? null : roleOf(pane.studyUid);
    const out = { source: pane, screen: pane.screen, study: study || "current", isBlank: !study, isOver: !pane.blank && !study, on: true, choices: [], choice: 0, withLook: true, leftOut: [...(pane.leftOut || [])] };
    if (!study) return out;
    const { seriesList: list } = studyOf(pane.studyUid);
    out.series = list[pane.seriesIndex];
    const forbidden = forbiddenOf(studyOf(pane.studyUid));
    // The planner goes through a study's series in this order; one that isn't for reading is found by nothing.
    const diagnostic = diagnosticOf(list);
    const among = pane.view && isStack(out.series) ? diagnostic.filter((s) => isStack(list[s])) : diagnostic;
    out.isFound = among.includes(pane.seriesIndex);
    out.choices = selectorsFor(list, pane.seriesIndex, among, forbidden);
    out.choice = out.choices.length - 1;
    const twin = screen.panes.findIndex((p) => !p.blank && p.studyUid === pane.studyUid && p.seriesIndex === pane.seriesIndex);
    if (twin < i) out.twin = twin;
    if (pane.fuse) {
      const role = roleOf(pane.fuse.studyUid);
      if (!role) out.leftOut.push("fusion-of-other-study");
      else {
        const isOther = role !== study;
        const { seriesList: from } = studyOf(pane.fuse.studyUid);
        const stacks = diagnosticOf(from).filter((s) => (isOther || s !== pane.seriesIndex) && isStack(from[s]));
        const choices = selectorsFor(from, pane.fuse.seriesIndex, stacks, forbiddenOf(studyOf(pane.fuse.studyUid)));
        out.fuse = { ...choices[choices.length - 1].selector, ...(isOther ? { study: role } : {}), ...(pane.fuse.look ? { look: pane.fuse.look } : {}) };
      }
    }
    return out;
  });
  // A prior hangs like the current study's pane that shows the most similar series.
  const priors = rules.HP_ROLES.slice(1).filter((role, i) => roles[role] && (!roles.paired || rules.isPriorRule(studyRules[i + 1])));
  panes.forEach((pane, i) => { if (priors.includes(pane.study)) followOf(screen, panes, pane, i); });
  const over = panes.filter((pane) => pane.isOver).length;
  if (over) notes.push(tn("{n} pane shows a fifth study and is saved as empty: a protocol has four studies at most.", "{n} panes show a fifth study and are saved as empty: a protocol has four studies at most.", over));
  return { screen, roles, rules: studyRules, panes, notes };
}

function followOf(screen, panes, pane, i) {
  if (pane.isBlank || pane.isAbsent || pane.twin != null) return;
  const candidates = panes.map((p, k) => ({ p, k })).filter(({ p }) => p.study === "current" && !p.isBlank && p.twin == null && lower(p.series.modality) === lower(pane.series.modality)
    && lower(p.series.laterality) === lower(pane.series.laterality) && lower(p.series.viewPosition) === lower(pane.series.viewPosition));
  if (!candidates.length) return;
  const cellOf = (k) => k - screen.panes.findIndex((p) => (p.screen || 0) === (screen.panes[k].screen || 0));
  const wordsIn = (series) => new Set(wordsOf(series, new Set()).single);
  const mine = wordsIn(pane.series);
  const plane = rules.classifySeries(pane.series).plane;
  const score = ({ p, k }) => (rules.classifySeries(p.series).plane === plane ? 100 : 0)
    + [...wordsIn(p.series)].filter((word) => mine.has(word)).length
    + ((screen.panes[k].screen || 0) !== (screen.panes[i].screen || 0) && cellOf(k) === cellOf(i) ? 0.5 : 0);
  const taken = new Set(panes.filter((p) => p.study === pane.study).map((p) => p.follows).filter((k) => k != null));
  const best = candidates.filter(({ k }) => !taken.has(k)).sort((a, b) => score(b) - score(a))[0];
  if (best) pane.follows = best.k;
}

const isLeft = (pane) => pane.isBlank || !pane.on;

function protocolOf(draft, { name, scope, auto, emptyPanes, priors } = {}) {
  const { screen, roles } = draft;
  const list = draft.rules.map((rule) => (rules.isPriorRule(rule) ? { prior: rule.prior } : Object.fromEntries(MATCH_KEYS.filter((key) => (rule[key] || []).length).map((key) => [key, [...rule[key]]]))));
  const panes = draft.panes.map((pane, i) => {
    const out = { study: pane.study };
    if (pane.screen != null) out.screen = pane.screen;
    if (isLeft(pane)) return { ...out, blank: true };
    if (pane.isAbsent) {
      const { absent } = pane.source;
      const isThere = ([key, value]) => !["sameAsPane", "sameSeriesAs"].includes(key) || !isLeft(draft.panes[value]);
      return { ...Object.fromEntries(Object.entries(absent).filter(isThere)), ...out };
    }
    const { source } = pane;
    const follows = pane.follows != null && !isLeft(draft.panes[pane.follows]);
    const twin = pane.twin != null && !isLeft(draft.panes[pane.twin]) ? pane.twin : null;
    if (follows) out.sameAsPane = pane.follows;
    else {
      Object.assign(out, pane.choices[pane.choice].selector);
      if (twin != null) out.sameSeriesAs = twin;
    }
    if (source.view) out.view = source.view;
    if (source.view === "3d") for (const key of ["preset", "camera"]) if (source[key] && source[key] !== "anterior") out[key] = source[key];
    const display = rules.hpSavedDisplay(source.display);
    if (display) out.display = display;
    if (pane.withLook) {
      if (pane.fuse) out.fuse = pane.fuse;
      if (source.look) out.look = source.look;
    }
    if (screen.link && source.linked) out.linked = source.linked;
    return out;
  });
  const protocol = {
    scope: scope === "org" ? "org" : "personal", name: rules.hpText(name), enabled: true, auto: auto !== false,
    // For a viewer that doesn't know `studies`.
    match: { ...list[0] },
    studies: list,
    layout: screen.screens ? screen.screens[0].layout : screen.layout,
    link: !!screen.link,
    ...(emptyPanes === "keep" ? { emptyPanes } : {}),
    ...(priors && Object.keys(priors).length ? { priors: { ...priors } } : {}),
    panes,
  };
  if (screen.screens && screen.screens.length > 1) protocol.screens = screen.screens.map(({ layout }) => ({ layout }));
  return protocol;
}

const seriesName = (series) => rules.hpText(series.seriesDescription) || t("Series {number}", { number: rules.hpText(series.seriesNumber) || "?" });

// The protocol hung again on the studies that are on screen -> per cell "" where it comes out as it is, else what is wrong.
function replay(draft, protocol) {
  const { screen, roles } = draft;
  const studyOf = (uid) => screen.studies.find((s) => s.uid === uid) || null;
  const current = studyOf(roles.current);
  const bound = rules.bindProtocol(protocol, current.summary, screen.related);
  const isTurned = !!bound && bound.protocol !== protocol;
  const chosen = roles.paired ? (bound && bound.companions) || [] : [null, roles.prior ? rules.selectPrior(current.summary, screen.related, protocol.priors) : null];
  const isOther = (role) => {
    const i = rules.HP_ROLES.indexOf(role);
    return i > 0 && (isTurned || !chosen[i] || chosen[i].studyInstanceUID !== roles[role]);
  };
  const of = (uid) => (uid ? { studyUid: uid, seriesList: studyOf(uid).seriesList } : null);
  const plan = rules.planHanging({ protocol, current: of(roles.current), prior: of(roles.prior), others: { third: of(roles.third), fourth: of(roles.fourth) } });
  return draft.panes.map((pane, i) => {
    if (isLeft(pane) || pane.isAbsent) return "";
    if (isOther(pane.study) || (pane.withLook && pane.fuse && isOther(pane.fuse.study))) return t("Another study would be taken here");
    const a = plan[i];
    if (!a || !Number.isInteger(a.seriesIndex)) return t("This pane would stay empty");
    if (a.studyUid === pane.source.studyUid && a.seriesIndex === pane.source.seriesIndex) return "";
    return t("Another series would be taken: {series}", { series: seriesName(studyOf(a.studyUid).seriesList[a.seriesIndex]) });
  });
}

// ---- words ----

const VIEWS = { get axial() { return t("axial"); }, get coronal() { return t("coronal"); }, get sagittal() { return t("sagittal"); }, "3d": "3D" };
const PROJECTIONS = { mip: "MIP", minip: "MinIP", get average() { return t("average"); } };
const number = (value) => String(Math.round(Number(value) * 100) / 100);

function windowWords(window) {
  if (window.unit === "SUVbw") return t("SUV {low} to {high}", { low: number(window.center - window.width / 2), high: number(window.center + window.width / 2) });
  return t("window {center}/{width} HU", { center: number(window.center), width: number(window.width) });
}

function lookWords(look) {
  const { window, colormap, slab, invert } = look || {};
  const map = colormap && typeof DV.cmFindColormap === "function" ? DV.cmFindColormap(colormap) : null;
  return [
    window && windowWords(window),
    colormap && ((map && map.label) || colormap),
    slab && t("{mm} mm slab, {mode}", { mm: number(slab.mm), mode: PROJECTIONS[slab.projection] || slab.projection }),
    invert && t("inverted"),
    look && look.opacity != null && t("{percent}% opacity", { percent: Math.round(look.opacity * 100) }),
  ].filter(Boolean);
}

// A series rule in words: "MR, axial, with "flair" in its description".
function selectorWords(selector) {
  return [
    selector.modality, selector.bodyPart, selector.laterality, selector.viewPosition,
    selector.plane && (selector.view ? t("acquired {plane}", { plane: VIEWS[selector.plane] }) : VIEWS[selector.plane]),
    ...(selector.imageTypes || []).map((type) => t("image type {type}", { type })),
    (selector.descriptions || []).length && t("with {words} in its description", { words: selector.descriptions.map((word) => `"${word}"`).join(t(" or ")) }),
    (selector.words || []).length && t("with the word {words} in its description", { words: selector.words.map((word) => `"${word}"`).join(t(" or ")) }),
    selector.rank ? t("number {n} of those that fit", { n: selector.rank + 1 }) : null,
  ].filter(Boolean).join(", ") || t("the main series");
}

// What a pane shows besides its series: the view, the window, the colours, what is fused.
function shownWords(pane) {
  const fuse = pane.fuse;
  return [
    pane.view && (pane.view === "3d" ? "3D" : t("{plane} plane", { plane: VIEWS[pane.view] })),
    ...lookWords(pane.look),
    fuse && [fuse.study && pane.isMany ? t("fused with {modality} of study {n}", { modality: fuse.modality, n: rules.HP_ROLES.indexOf(fuse.study) + 1 })
      : fuse.study ? t("fused with {modality} of another study", { modality: fuse.modality }) : t("fused with {modality}", { modality: fuse.modality }), ...lookWords(fuse.look)].join(", "),
  ].filter(Boolean).join(", ");
}

function describe(draft, i) {
  const pane = draft.panes[i];
  if (pane.isBlank) return t("Empty");
  if (pane.isAbsent) {
    const { absent } = pane.source;
    const like = Number.isInteger(absent.sameAsPane) && !isLeft(draft.panes[absent.sameAsPane]);
    const prior = like ? t("the prior's series like pane {n}", { n: absent.sameAsPane + 1 }) : t("the prior: {series}", { series: selectorWords(absent) });
    return t("{series} (this patient has no prior)", { series: prior });
  }
  const words = shownWords({ isMany: draft.rules.length > 2, view: pane.source.view, ...(pane.withLook ? { look: pane.source.look, fuse: pane.fuse } : {}) });
  const follows = pane.follows != null && !isLeft(draft.panes[pane.follows]);
  const series = follows ? t("the prior's series like pane {n}", { n: pane.follows + 1 }) : selectorWords(pane.choices[pane.choice].selector);
  const line = [series, words].filter(Boolean).join("; ");
  // Of more than two studies the reader is told which.
  return draft.rules.length > 2 ? t("Study {n}: {series}", { n: rules.HP_ROLES.indexOf(pane.study) + 1, series: line }) : line;
}

function noteOf(draft, i) {
  const pane = draft.panes[i];
  if (isLeft(pane) || pane.isAbsent || pane.follows != null) return "";
  const { count, selector } = pane.choices[pane.choice];
  if (!pane.isFound) return t("This series isn't one to read by itself: a protocol does not find it.");
  if (count > 1) return t("{count} series fit; number {n} of them is used.", { count, n: (selector.rank || 0) + 1 });
  return "";
}

const LEFT_OUT = {
  "mr-window": () => t("the MR window (its values differ from scanner to scanner)"),
  "pet-window": () => t("the PET range (this PET has no SUV)"),
  "other-window": () => t("the window (its values have no unit)"),
  "oblique": () => t("the oblique plane (the pane opens as a stack)"),
  "fusion-of-other-study": () => t("the fusion with a series of another study"),
};
// What of a pane isn't kept, in words; places, zoom and crops are never kept, and said once for all in the dialog.
const leftOutWords = (draft, i) => (isLeft(draft.panes[i]) ? [] : draft.panes[i].leftOut.map((code) => LEFT_OUT[code]()));

const api = { draftOf, protocolOf, replay, describe, noteOf, leftOutWords, selectorWords, shownWords, lookWords, windowWords, selectorsFor, studyRule, seriesName };
if (typeof module !== "undefined" && module.exports) module.exports = api;
DV.hangingSave = api;
})((globalThis.DV = globalThis.DV || {}));
