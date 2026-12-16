/**
 * DVDateFormat - how the viewer writes a DICOM date (DA, YYYYMMDD) wherever it shows one: the patient bar, the series
 * list, a prior's label, the documents window and the study picker all go through format().
 *
 *   set("YYYYMMDD" | "YYYY-MM-DD" | "MM/DD/YYYY") -> boolean   the format; an unknown one is named on the console and ignored
 *   get()                                                       the format now (default "YYYY-MM-DD")
 *   format(da) -> string                                         a whole, real calendar date written in the format; anything
 *                                                                else (a year only, "2026.12.01", month 13, text) is returned as
 *                                                                stored; a missing value is ""
 *   onChange(fn) -> off                                          fn(format) after the format changed
 *
 * Classic script (UMD: module.exports in node).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVDateFormat = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const FORMATS = Object.freeze(["YYYYMMDD", "YYYY-MM-DD", "MM/DD/YYYY"]);
  let current = "YYYY-MM-DD";
  const listeners = new Set();

  function set(format) {
    if (!FORMATS.includes(format)) {
      console.warn(`[viewer] unknown date format "${format}", expected one of ${FORMATS.join(", ")}`);
      return false;
    }
    if (format === current) return true;
    current = format;
    listeners.forEach((fn) => {
      try {
        fn(current);
      } catch (error) {
        console.warn("[viewer] a date format listener failed", error && error.message ? error.message : error);
      }
    });
    return true;
  }

  function format(da) {
    if (da == null) return "";
    const stored = String(da);
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(stored);
    if (!m) return stored;
    const month = Number(m[2]);
    const day = Number(m[3]);
    // A real day of that month (leap years included).
    const probe = new Date(Date.UTC(2000, month - 1, day));
    probe.setUTCFullYear(Number(m[1]));
    if (month < 1 || month > 12 || day < 1 || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return stored;
    if (current === "YYYYMMDD") return stored;
    if (current === "MM/DD/YYYY") return `${m[2]}/${m[3]}/${m[1]}`;
    return `${m[1]}-${m[2]}-${m[3]}`;
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { FORMATS, set, get: () => current, format, onChange };
});
