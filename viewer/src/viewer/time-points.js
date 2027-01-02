/**
 * time-points.js - a scan that takes the same slices again and again over time (CT and MR perfusion, dynamic contrast MR, gated or
 * multiphase CT, a cine of one slice), as slices x time points. The time points are in one series, in the frames of one
 * enhanced object, or each in a series of its own.
 *
 *   DV.timeScanOf(entry, series) -> TimeScan or null, for a study's entry (metadata, seriesList) and one of its seriesList
 *     points      [{label, seconds, percent}]: the time points in order. label: "12.4 s", "40%", or "" where the files give only
 *                 their order. seconds: since the first one, or null
 *     slices      how many slices there are, in the order in which the first time point's images are in the series
 *     isAcross    whether each time point is a series of its own
 *     at(sop, frame) -> {t, k} (both from 0) or null
 *     image(t, k) -> {series, sop, imageIndex, frame}, or null: that slice was not taken at that time
 *     nearest(t, k) -> k of the slice nearest to k that time point t has
 *
 * Images are at one position for other reasons, too: diffusion b-values and directions, echoes, inversion times, magnitude and
 * phase, two kernels. A scan whose images differ in one of these is none of time points (null): what is a time and what isn't
 * could be told apart only by guessing. The same where the files don't say the time or the order of every image.
 *
 * What says the time, the first of these that every image has and that differs between all images at a position:
 * Temporal Position Index or Identifier, Nominal Percentage of Cardiac Phase (or a CT's "TP80PC" in Scan Options), Trigger (Delay) Time, Frame Reference Time (PET),
 * Acquisition Number, Acquisition Date and Time, Content Date and Time (its order only: it may be when the image was made).
 * Of time points that are each a series also the percentage in their names, where these are a whole cycle ("Gated, 0%" to "Gated,
 * 90%", a breathing-gated CT for radiotherapy): such series often have one and the same time.
 */
(function (DV) {
"use strict";
const MODALITIES = new Set(["CT", "MR", "PT"]);
const SAME_PLACE_MM = 0.05; // table and header rounding: images nearer than this along the normal are at one position
const SAME_PLACE_PX = 0.5; // and in the plane
const MIN_REPEATED = 0.8; // of the positions: fewer are slices taken twice, not a scan over time
const MIN_FILLED = 0.75; // of slices x time points
const DIFFUSION = /(^|[^a-z])(dwi|dti|diff|adc|trace)/i;
// Words that tell one phase of a contrast scan from another. A pair of series is only taken for two phases with one of these.
const PHASE = /(?<![a-z])(?:arter[a-z]*|art|portal|venous|vein|ven|pv|delay[a-z]*|nephro[a-z]*|pyelo[a-z]*|excret[a-z]*|equilib[a-z]*|early|late|washout|phase|ph|dyn[a-z]*|temporal|time|point|tp|pass)(?![a-z])|\d ?%/gi;
const OTHER_WORDS = /(?<![a-z])(?:pre|post|non|without|with|w\/?o|contrast|con|c[+-]|gd|sec|min|s)(?![a-z])/gi;

const list = (value) => (Array.isArray(value) ? value : value && Array.isArray(value.Value) ? value.Value : value == null || value === "" ? [] : String(value).split("\\"));
const item = (value, index = 0) => {
  const found = list(value)[index];
  return found && typeof found === "object" ? found : null;
};
const text = (value) => list(value).map((v) => String(v).trim()).join("\\");
const number = (value) => {
  const first = list(value)[0];
  const n = first == null || String(first).trim() === "" ? NaN : Number(first);
  return Number.isFinite(n) ? n : null;
};
const numbers = (value) => list(value).map(Number);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const isRising = (values) => values.every((v, i) => v !== null && (i === 0 || v > values[i - 1]));

// "20261201", "101502.25" -> seconds, of the day without a date; "20261201101502.25" the same. null: none.
function secondsOf(date, time) {
  const clock = /^(\d{2}):?(\d{2}):?(\d{2}(?:\.\d+)?)?/.exec(text(time));
  if (!clock) return null;
  const day = /^(\d{4})[.-]?(\d{2})[.-]?(\d{2})/.exec(text(date));
  const from = day ? Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) / 1000 : 0;
  return from + Number(clock[1]) * 3600 + Number(clock[2]) * 60 + (Number(clock[3]) || 0);
}
const secondsOfDateTime = (value) => {
  const at = /^(\d{8})(\d{6}(?:\.\d+)?)/.exec(text(value));
  return at ? secondsOf(at[1], at[2]) : null;
};

// One frame's attributes: its own functional group's, the shared one's, else the object's.
function reader(metadata, frame) {
  const groups = [item(metadata.PerFrameFunctionalGroupsSequence, frame), item(metadata.SharedFunctionalGroupsSequence)].filter(Boolean);
  return {
    top: (key) => metadata[key],
    of(sequence, key) {
      for (const group of groups) {
        const found = item(group[sequence]);
        if (found && list(found[key]).length) return found[key];
      }
      return undefined;
    },
    either(sequence, key, topKey = key) {
      const own = this.of(sequence, key);
      return own === undefined ? metadata[topKey] : own;
    },
  };
}

// What two images at one position may differ in for another reason than the time.
function signatureOf(r) {
  if (r.signature === undefined) r.signature = readSignature(r);
  return r.signature;
}

function readSignature(r) {
  const directions = item(r.of("MRDiffusionSequence", "DiffusionGradientDirectionSequence"));
  const imageType = ["MRImageFrameTypeSequence", "CTImageFrameTypeSequence", "PETFrameTypeSequence"].map((s) => r.of(s, "FrameType")).find((v) => v !== undefined) ?? r.top("ImageType");
  const sequence = /b\d+/i.exec(text(r.top("SequenceName")));
  return JSON.stringify([
    list(imageType).filter((v) => !/\d{2,}/.test(v)).map(String),
    number(r.either("MRDiffusionSequence", "DiffusionBValue")),
    text(directions ? directions.DiffusionGradientOrientation : r.top("DiffusionGradientOrientation")),
    sequence ? sequence[0] : "",
    number(r.either("MREchoSequence", "EffectiveEchoTime", "EchoTime")), number(r.top("EchoNumbers")),
    text(r.either("MRModifierSequence", "InversionTimes", "InversionTime")),
    number(r.either("MRTimingAndRelatedParametersSequence", "FlipAngle")),
    text(r.either("CTReconstructionSequence", "ConvolutionKernel")), number(r.either("CTXRayDetailsSequence", "KVP")),
    number(r.either("PixelMeasuresSequence", "SliceThickness")), text(r.top("FilterType")),
  ]);
}

const looksDiffusion = (r) => DIFFUSION.test(`${text(r.top("SeriesDescription"))} ${text(r.top("ProtocolName"))}`) || /DIFFUSION|ADC|TRACEW/i.test(text(r.top("ImageType")));

// The frame's times: `order` is what sorts the time points, by the keys above; the rest is what says how long after the first.
function timesOf(r) {
  const at = secondsOfDateTime(r.of("FrameContentSequence", "FrameAcquisitionDateTime")) ?? secondsOfDateTime(r.top("AcquisitionDateTime")) ?? secondsOf(r.top("AcquisitionDate"), r.top("AcquisitionTime"));
  // "TP80PC0796": a heart CT that was reconstructed at 80% of the heartbeat, and says it nowhere else.
  const named = /(?:^|\\)TP(\d{1,3})PC/.exec(text(r.top("ScanOptions")));
  const percent = number(r.either("CardiacSynchronizationSequence", "NominalPercentageOfCardiacPhase")) ?? (named ? Number(named[1]) : null);
  const trigger = number(r.either("CardiacSynchronizationSequence", "NominalCardiacTriggerDelayTime", "TriggerTime"));
  const reference = number(r.top("FrameReferenceTime"));
  const offset = number(r.of("TemporalPositionSequence", "TemporalPositionTimeOffset"));
  return {
    order: {
      temporal: number(r.either("FrameContentSequence", "TemporalPositionIndex", "TemporalPositionIdentifier")),
      offset, percent, trigger, reference,
      acquisition: number(r.either("FrameContentSequence", "FrameAcquisitionNumber", "AcquisitionNumber")),
      time: at,
      content: secondsOf(r.top("ContentDate"), r.top("ContentTime")),
    },
    offset, percent, at,
    trigger: trigger === null ? null : trigger / 1000,
    reference: reference === null ? null : reference / 1000,
  };
}
// Their values name a time point; those of the others are when an image was taken, which differs from slice to slice.
const NAMES_THE_POINT = new Set(["temporal", "offset", "percent", "acquisition"]);
const ORDER_KEYS = ["temporal", "offset", "percent", "trigger", "reference", "acquisition", "time", "content"];

const framesKnown = new WeakMap(); // an image's metadata -> what readFrames read: a study that is arriving is measured again with each part

// An image's frames, [{r, ipp, shape}], or null where one has no place.
function readFrames(metadata) {
  if (!framesKnown.has(metadata)) {
    const count = Math.max(1, Math.floor(number(metadata.NumberOfFrames)) || 1);
    const out = [];
    const ofAll = { rows: number(metadata.Rows), columns: number(metadata.Columns), frameOfReference: text(metadata.FrameOfReferenceUID) };
    for (let frame = 0; frame < count; frame += 1) {
      const r = reader(metadata, frame);
      const iop = numbers(r.either("PlaneOrientationSequence", "ImageOrientationPatient"));
      const ipp = numbers(r.either("PlanePositionSequence", "ImagePositionPatient"));
      const spacing = numbers(r.either("PixelMeasuresSequence", "PixelSpacing"));
      if (iop.length < 6 || ipp.length < 3 || !(spacing[0] > 0) || !(spacing[1] > 0) || ![...iop, ...ipp].every(Number.isFinite)) break;
      out.push({ r, ipp, shape: { iop, spacing, ...ofAll } });
    }
    framesKnown.set(metadata, out.length === count ? out : null);
  }
  return framesKnown.get(metadata);
}

// Every frame of the series' images with its place, or null where one has none or they are not parallel and of one size.
function framesOf(series, find) {
  const images = (series.instances || []).filter((inst) => inst.kind === "image");
  const frames = [];
  let first = null;
  for (const [imageIndex, image] of images.entries()) {
    const metadata = find(image.seriesInstanceUID, image.sopInstanceUID);
    if (!metadata || Number(metadata.SamplesPerPixel) > 1) return null;
    const read = readFrames(metadata);
    if (!read) return null;
    for (const [frame, { r, ipp, shape }] of read.entries()) {
      if (!first) first = { ...shape, normal: cross(shape.iop, shape.iop.slice(3)) };
      else if (!isSameShape(first, shape)) return null;
      frames.push({ series, sop: image.sopInstanceUID, imageIndex, frame, r, along: dot(ipp, first.normal), across: [dot(ipp, first.iop) / first.spacing[1], dot(ipp, first.iop.slice(3)) / first.spacing[0]] });
    }
  }
  return frames.length > 1 ? { frames, shape: first } : null;
}

const isSameShape = (a, b) => a.rows === b.rows && a.columns === b.columns && a.frameOfReference === b.frameOfReference
  && a.iop.every((v, i) => Math.abs(v - b.iop[i]) <= 1e-3) && a.spacing.every((v, i) => Math.abs(v - b.spacing[i]) <= 1e-3 * v);

// The frames by position, [[frame...]...] along the normal, or null where those at one height are beside each other.
function positionsOf(frames) {
  const sorted = [...frames].sort((a, b) => a.along - b.along);
  const positions = [];
  for (const f of sorted) {
    const last = positions[positions.length - 1];
    if (last && f.along - last[0].along <= SAME_PLACE_MM) {
      if (f.across.some((v, i) => Math.abs(v - last[0].across[i]) > SAME_PLACE_PX)) return null;
      last.push(f);
    } else positions.push([f]);
  }
  return positions;
}

// The frames of each position by time point: [Map(t -> frame)...], and how many time points; or null where `key` doesn't tell.
function byTime(positions, key) {
  const of = (f) => f.times.order[key];
  if (!positions.every((frames) => frames.every((f) => of(f) !== null) && new Set(frames.map(of)).size === frames.length)) return null;
  let grid;
  let count;
  if (NAMES_THE_POINT.has(key)) {
    const values = [...new Set(positions.flat().map(of))].sort((a, b) => a - b);
    count = values.length;
    const at = new Map(values.map((v, t) => [v, t]));
    grid = positions.map((frames) => new Map(frames.map((f) => [at.get(of(f)), f])));
  } else {
    count = Math.max(...positions.map((frames) => frames.length));
    const ranked = positions.map((frames) => [...frames].sort((a, b) => of(a) - of(b)));
    // A position with all of them: the others' missing ones are told by the nearest of its times.
    const whole = ranked.filter((frames) => frames.length === count);
    const times = Array.from({ length: count }, (_, t) => median(whole.map((frames) => of(frames[t]))));
    grid = ranked.map((frames) => {
      if (frames.length === count) return new Map(frames.map((f, t) => [t, f]));
      return new Map(frames.map((f) => [times.reduce((best, time, t) => (Math.abs(time - of(f)) < Math.abs(times[best] - of(f)) ? t : best), 0), f]));
    });
    if (grid.some((points, p) => points.size !== positions[p].length)) return null;
  }
  const filled = grid.reduce((n, points) => n + points.size, 0);
  return count > 1 && filled >= MIN_FILLED * count * grid.length ? { grid, count, key } : null;
}

const decimals = (value, digits) => String(Number(value.toFixed(digits)));

// What each time point says of itself, from its frames ([[frame...] by time point]) and the key that sorted them.
function pointsOf(framesByPoint, key) {
  const of = (name) => framesByPoint.map((frames) => (frames.every((f) => f.times[name] !== null) ? median(frames.map((f) => f.times[name])) : null));
  const percent = of("percent");
  if (key !== "content" && isRising(percent)) return percent.map((v) => ({ label: `${decimals(v, 1)}%`, seconds: null, percent: v }));
  // The key's own times first: a gated scan's acquisition times say nothing of the phase.
  const names = [key === "trigger" ? "trigger" : key === "reference" ? "reference" : "offset", "offset", "at", "trigger", "reference"];
  const seconds = names.map(of).find(isRising);
  if (!seconds || key === "content") return framesByPoint.map(() => ({ label: "", seconds: null, percent: null }));
  const since = seconds.map((v) => v - seconds[0]);
  const isShort = since[since.length - 1] < 2; // one heartbeat
  return since.map((v) => ({ label: isShort ? `${Math.round(v * 1000)} ms` : `${v < 100 ? decimals(v, 1) : Math.round(v)} s`, seconds: v, percent: null }));
}

class TimeScan {
  // grid: [Map(t -> frame)] by position along the normal.
  constructor(grid, count, key, isAcross) {
    // Slice 1 is the first image that the reader sees: the way that the first time point's images are in.
    const first = grid.map((points) => points.get(0)).filter(Boolean);
    const rank = (f) => f.imageIndex * 1e5 + f.frame;
    this.grid = first.length > 1 && rank(first[0]) > rank(first[first.length - 1]) ? [...grid].reverse() : grid;
    this.slices = grid.length;
    this.isAcross = isAcross;
    this.points = pointsOf(Array.from({ length: count }, (_, t) => grid.map((points) => points.get(t)).filter(Boolean)), key);
    this.places = new Map();
    this.grid.forEach((points, k) => points.forEach(({ sop, frame }, t) => this.places.set(`${sop}/${frame}`, { t, k })));
  }

  at(sop, frame = 0) {
    return this.places.get(`${sop}/${frame}`) || null;
  }

  image(t, k) {
    const f = this.grid[k] && this.grid[k].get(t);
    return f ? { series: f.series, sop: f.sop, imageIndex: f.imageIndex, frame: f.frame } : null;
  }

  nearest(t, k) {
    for (let away = 0; away < this.slices; away += 1) {
      for (const at of [k - away, k + away]) if (this.image(t, at)) return at;
    }
    return k;
  }
}

// The time points of one series, or null.
function scanWithin(measured) {
  const positions = positionsOf(measured.frames);
  if (!positions || positions.filter((frames) => frames.length > 1).length < MIN_REPEATED * positions.length) return null;
  if (looksDiffusion(measured.frames[0].r)) return null;
  const signature = signatureOf(measured.frames[0].r);
  if (!measured.frames.every((f) => signatureOf(f.r) === signature)) return null;
  for (const f of measured.frames) f.times = timesOf(f.r);
  for (const key of ORDER_KEYS) {
    const found = byTime(positions, key);
    if (found) return new TimeScan(found.grid, found.count, found.key, false);
  }
  return null;
}

const nameWithoutPhase = (name) => name.replace(PHASE, " ").replace(OTHER_WORDS, " ").replace(/[\d.]+(?:(?:st|nd|rd|th)(?![a-z]))?/gi, " ").replace(/[^a-z]+/gi, " ").trim().toLowerCase();
const isPhase = (name) => new RegExp(PHASE.source, "i").test(name);

// The phases of a cycle that only the series' names tell: each name has a word for it and one percentage, and is otherwise the same, and they are a whole
// cycle in even steps, from 0% and without 100% (that is 0% again). A few percentages of anything else, as of a reconstruction
// ("ASIR 20%", "ASIR 40%"), are none. One number beside the percentage may run with the phases ("I00003, Gated, 0%", "I00004, Gated, 10%"), up or down by one.
// [[member, percent]...] by cycle, each in order.
const MIN_NAMED_PHASES = 4;
const GATED = /gat(?:ed|ing)|phase|(?<![a-z])ph(?![a-z])|resp|breath|cardiac|cycle|(?<!\d)4 ?d(?:ct)?(?![a-z])|(?<![a-z])t ?= ?\d/i;
const RECONSTRUCTION = /(?<![a-z])(?:asir|(?:as|dr)(?![a-z]))|idose|admire|safire|iterat|recon|strength|blend|dose/i;
function cyclesByName(members) {
  const gated = [];
  for (const member of members) {
    const description = member.series.seriesDescription || "";
    const found = [...description.matchAll(/(\d+(?:\.\d+)?) ?%/g)];
    if (found.length !== 1 || !GATED.test(description) || RECONSTRUCTION.test(description)) continue;
    gated.push({ member, percent: Number(found[0][1]), name: description.replace(found[0][0], "%") });
  }
  const isWhole = (cycle) => cycle.length >= MIN_NAMED_PHASES && cycle.every(({ percent }, i) => Math.abs(percent - (100 * i) / cycle.length) <= 1);
  const runs = (cycle) => [1, -1].some((step) => cycle.every(({ count }, i) => count === cycle[0].count + step * i));
  const whole = [];
  const take = (named, isCycle) => {
    const cycles = new Map();
    for (const one of named) {
      if (!cycles.has(one.name)) cycles.set(one.name, []);
      cycles.get(one.name).push(one);
    }
    const found = [...cycles.values()].map((cycle) => cycle.sort((a, b) => a.percent - b.percent)).filter(isCycle);
    whole.push(...found);
    const taken = new Set(found.flat().map(({ member }) => member));
    return ({ member }) => !taken.has(member);
  };
  let left = gated.filter(take(gated, isWhole));
  const numbersIn = ({ name }) => [...name.matchAll(/\d+(?:\.\d+)*/g)];
  // Which of the numbers it is, each tried in its turn: all others have to be the same.
  for (let n = 0; n < Math.max(0, ...left.map((one) => numbersIn(one).length)); n++) {
    const counted = left.flatMap((one) => {
      const found = numbersIn(one)[n];
      return found ? [{ ...one, count: Number(found[0]), name: `${one.name.slice(0, found.index)}#${one.name.slice(found.index + found[0].length)}` }] : [];
    });
    // Two cycles may be numbered one after the other: the next one starts where the number jumps or the percentage starts over.
    counted.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.count - b.count));
    let cycle = 0;
    const apart = counted.map((one, i) => {
      const last = counted[i - 1];
      if (last && (one.name !== last.name || one.count !== last.count + 1 || Math.abs(one.percent - last.percent) > 50)) cycle += 1;
      return { ...one, name: cycle };
    });
    left = left.filter(take(apart, (phases) => isWhole(phases) && runs(phases)));
  }
  return whole.map((cycle) => cycle.map(({ member, percent }) => [member, percent]));
}

// The time points that are each a series of one volume, of the same slices taken the same way: Map(series -> TimeScan).
function scansAcross(measured) {
  const groups = new Map();
  for (const [series, one] of measured) {
    const positions = one && positionsOf(one.frames);
    if (!positions || positions.length < 2 || positions.some((frames) => frames.length > 1) || !one.shape.frameOfReference) continue;
    const { r } = one.frames[0];
    if (looksDiffusion(r)) continue;
    const name = nameWithoutPhase(series.seriesDescription || "");
    const id = JSON.stringify([series.modality, one.shape.frameOfReference, one.shape.rows, one.shape.columns, positions.length, name, number(r.top("RepetitionTime")), signatureOf(r)]);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ series, ...one, positions });
  }
  const out = new Map();
  for (const members of groups.values()) {
    const [first] = members;
    const isSame = (one) => isSameShape(first.shape, one.shape) && one.positions.every(([f], p) => {
      const [of] = first.positions[p];
      return Math.abs(f.along - of.along) <= SAME_PLACE_MM && f.across.every((v, i) => Math.abs(v - of.across[i]) <= SAME_PLACE_PX);
    });
    const phases = members.filter(isSame);
    const isEnough = (some) => some.length > 2 || (some.length === 2 && some.some(({ series }) => isPhase(series.seriesDescription || "")));
    if (!isEnough(phases)) continue;
    for (const { frames } of phases) for (const f of frames) f.times = timesOf(f.r);
    const gridOf = (ordered) => first.positions.map((_, p) => new Map(ordered.map((phase, t) => [t, phase.positions[p][0]])));
    const signature = signatureOf(first.frames[0].r);
    const isNamed = ({ frames }) => frames.every((f) => f.times.percent === null && signatureOf(f.r) === signature);
    const named = new Set();
    for (const cycle of cyclesByName(phases.filter(isNamed))) {
      for (const [{ frames }, percent] of cycle) for (const f of frames) f.times.percent = percent;
      const scan = new TimeScan(gridOf(cycle.map(([phase]) => phase)), cycle.length, "percent", true);
      for (const [phase] of cycle) {
        out.set(phase.series, scan);
        named.add(phase);
      }
    }
    const others = phases.filter((phase) => !named.has(phase));
    if (!isEnough(others)) continue;
    // Of a whole series: the earliest of its images.
    for (const name of ["percent", "at"]) {
      const values = others.map(({ frames }) => (frames.every((f) => f.times[name] !== null) ? frames.reduce((least, f) => Math.min(least, f.times[name]), Infinity) : null));
      if (values.includes(null) || new Set(values).size !== values.length) continue;
      const order = others.map((_, i) => i).sort((a, b) => values[a] - values[b]);
      const scan = new TimeScan(gridOf(order.map((i) => others[i])), others.length, name === "percent" ? "percent" : "time", true);
      for (const { series } of others) out.set(series, scan);
      break;
    }
  }
  return out;
}

const studies = new WeakMap(); // a study's seriesList (another one once it has been read again) -> {within: Map, across: Map | null}

function timeScanOf(entry, series) {
  const seriesList = entry && entry.seriesList;
  if (!Array.isArray(seriesList) || !seriesList.includes(series) || !mayBe(series)) return null;
  if (!studies.has(seriesList)) studies.set(seriesList, { measured: new Map(), within: new Map(), across: null });
  const known = studies.get(seriesList);
  const find = (seriesUid, sop) => DV.findInstanceMetadataInStudy(entry.metadata, seriesUid, sop);
  const measure = (one) => {
    if (!known.measured.has(one)) {
      const measured = framesOf(one, find);
      known.measured.set(one, measured);
      known.within.set(one, measured && scanWithin(measured));
    }
    return known.measured.get(one);
  };
  measure(series);
  const own = known.within.get(series);
  if (own) return own;
  if (!known.across) known.across = scansAcross(new Map(seriesList.filter(mayBe).map((one) => [one, measure(one)]).filter(([one]) => !known.within.get(one))));
  return known.across.get(series) || null;
}

const mayBe = (series) => MODALITIES.has(String(series.modality || "").trim().toUpperCase()) && !series.slide && !series.isKosReference;

Object.assign(DV, { timeScanOf });
if (typeof module !== "undefined" && module.exports) module.exports = { timeScanOf };
})((globalThis.DV = globalThis.DV || {}));
