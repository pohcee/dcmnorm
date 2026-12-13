"use strict";
// The dates and times an object we write carries (common.js daOf/tmOf): in the source's TimezoneOffsetFromUTC (copied)
// when it has one, else in local time with no offset. `ds` is a builder's dataset (hex keys).
const assert = require("node:assert/strict");

// Local time is pinned to a zone away from UTC, so a builder that wrote UTC (or dropped the study's facts) can't pass as
// "local" on a UTC host (a CI runner).
process.env.TZ = "America/Chicago";

const pad = (n) => String(n).padStart(2, "0");

function expected(now, tz) {
  if (tz) {
    const minutes = (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5))) * (tz[0] === "-" ? -1 : 1);
    const iso = new Date(now.getTime() + minutes * 60000).toISOString();
    return { da: iso.slice(0, 10).replace(/-/g, ""), tm: iso.slice(11, 19).replace(/:/g, "") };
  }
  return {
    da: `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    tm: `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  };
}

const one = (ds, tag) => (ds[tag] && Array.isArray(ds[tag].Value) ? ds[tag].Value[0] : undefined);

// Every own DA/TM pair the dataset has (InstanceCreation, Series, Content, PresentationCreation, DateOfSecondaryCapture).
const PAIRS = [["00080012", "00080013"], ["00080021", "00080031"], ["00080023", "00080033"], ["00700082", "00700083"], ["00181012", "00181014"]];

function expectStudyClock(ds, now, tz) {
  const want = expected(now, tz);
  let checked = 0;
  for (const [da, tm] of PAIRS) {
    if (!ds[da]) continue;
    assert.deepEqual([one(ds, da), one(ds, tm)], [want.da, want.tm], `${da}/${tm}`);
    checked += 1;
  }
  assert.ok(checked >= 2, "the object has its own dates");
  if (tz) assert.equal(one(ds, "00080201"), tz, "TimezoneOffsetFromUTC copied");
  else assert.equal(ds["00080201"], undefined, "no TimezoneOffsetFromUTC without the source's");
}

const withTz = (facts, tz) => ({ ...facts, values: { ...facts.values, "00080201": tz } });

module.exports = { expectStudyClock, withTz };
