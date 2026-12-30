// What a study is beside the open one: the current one, a prior and which, of the same day, later. By the dates and by the rule that
// hangs priors, so that "prior 2" here is the one that a protocol means by it.
import { STUDY_ROLES, isHostRole, plain } from "./check.js";

const dateOf = (study) => (/^\d{8}$/.test(String((study && study.studyDate) || "")) ? String(study.studyDate) : "");
const timeOf = (study) => {
  const digits = String((study && study.studyTime) || "").replace(/:/g, "");
  return /^\d{2,6}(\.\d+)?$/.test(digits) ? digits.split(".")[0].padEnd(6, "0") : "";
};

function beside(open, study) {
  const [here, there] = [dateOf(open), dateOf(study)];
  if (!here || !there) return "undated";
  if (there !== here) return there < here ? "prior" : "later";
  const [now, then] = [timeOf(open), timeOf(study)];
  if (!now || !then || now === then) return "sameDay";
  return then < now ? "prior" : "later";
}

// In whole units, as people say it.
function ageOf(open, study) {
  const [here, there] = [dateOf(open), dateOf(study)];
  if (!here || !there || here === there) return null;
  const [first, last] = here < there ? [here, there] : [there, here];
  const parts = (text) => [Number(text.slice(0, 4)), Number(text.slice(4, 6)), Number(text.slice(6, 8))];
  const [a, b] = [parts(first), parts(last)];
  const days = Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
  const months = (b[0] - a[0]) * 12 + b[1] - a[1] - (b[2] < a[2] ? 1 : 0);
  const isLater = there > here;
  if (months < 1) return { n: days, unit: "day", isLater };
  return months < 24 ? { n: months, unit: "month", isLater } : { n: Math.floor(months / 12), unit: "year", isLater };
}

/**
 * rolesOf(rules)(open, study, others, { settled, marks }) -> { role, place, of, age, marks }
 *
 * rules: the hanging rules (hanging-protocol.js), whose selectPriors says which studies compare with the open one. open, study, others: study
 * summaries, others of the patient's other studies. settled: they are all known. Until then no prior has a number.
 * marks: { [studyUid]: words }, the host's.
 * role: one of STUDY_ROLES. place, of: the prior's number, the most recent first, and how many there are; null for none.
 * age: { n, unit: "day" | "month" | "year", isLater } from the open study, or null.
 */
export const rolesOf = (rules) => (open, study, others = [], { settled = true, marks = {} } = {}) => {
  const uid = study && study.studyInstanceUID;
  const said = Object.hasOwn(marks || {}, uid) ? [].concat(marks[uid]).filter(isHostRole).map((word) => plain(word).trim()) : [];
  if (!open || !study || uid === open.studyInstanceUID) return { role: "current", place: null, of: null, age: null, marks: said };
  const role = beside(open, study);
  let place = null;
  let of = null;
  if (settled && dateOf(open) && (role === "prior" || role === "sameDay")) {
    const rows = others.some((row) => row.studyInstanceUID === uid) ? others : [...others, study];
    const priors = rules.selectPriors(open, rows).map((row) => row.studyInstanceUID);
    const at = priors.indexOf(uid);
    if (at >= 0) [place, of] = [at + 1, priors.length];
  }
  return { role, place, of, age: ageOf(open, study), marks: said };
};

/** Whether the study is what a rule asks for: a role, { prior: 1 to 9 or "oldest" }, or a word of the host's. */
export function hasRole(study, wanted) {
  const { role = "current", place = null, of = null, marks = [] } = study || {};
  if (typeof wanted === "object") return place !== null && (wanted.prior === "oldest" ? place === of : place === wanted.prior);
  if (STUDY_ROLES.includes(wanted)) return role === wanted;
  const word = wanted.trim().toLowerCase();
  return marks.some((mark) => mark.toLowerCase() === word);
}

/** What a study is, in few words: "PRIOR 2 · BASELINE". t: the viewer's i18n. */
export function roleText(study, t) {
  const { role = "current", place = null, of = null, marks = [] } = study || {};
  const prior = () => {
    if (place === null) return t("PRIOR");
    return of > 1 && place === of ? t("PRIOR {n} (OLDEST)", { n: place }) : t("PRIOR {n}", { n: place });
  };
  const own = { current: () => t("CURRENT"), prior, sameDay: () => t("SAME DAY"), later: () => t("LATER"), undated: () => t("OTHER STUDY") }[role];
  return [own(), ...marks.map((mark) => mark.toUpperCase())].join(" · ");
}

export function ageText(age, t) {
  if (!age) return "";
  const n = age.n;
  return {
    day: () => (age.isLater ? t("{n} d later", { n }) : t("{n} d earlier", { n })),
    month: () => (age.isLater ? t("{n} mo later", { n }) : t("{n} mo earlier", { n })),
    year: () => (age.isLater ? t("{n} y later", { n }) : t("{n} y earlier", { n })),
  }[age.unit]();
}
