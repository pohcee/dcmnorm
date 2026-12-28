// The images of the open study as an extension is told of them, and small pictures of them (docs/viewer.md "Extensions",
// images.list and images.render): for work over many images that no pane shows, such as asking a model about all of them.
//
//   createPictures({ DV, live, allowed }) -> { images, render }
//     images()   [{ study, series, sop, frames, columns, rows, modality, ... }], in the order of the series list
//     render(reference, { maxSize, format, window }, signal) -> Promise<{ blob, width, height, columns, rows, burnedIn } | null>
//                the frame windowed to 8 bits by the source's own renderer, decoded in a worker after everything that a pane
//                waits for, never larger than the image. Pixels only: no text, graphics or measurement. null: it isn't here (yet),
//                can't be shown as one picture (a slide), pictures aren't allowed, or its content was replaced meanwhile.
//                A part of a slide is one: reference { sop, region, focalPlane, opticalPath }, drawn by slide-region.js
import { drawSlideRegion } from "./slide-region.js";

const first = (value) => (Array.isArray(value) ? value[0] : value);
const text = (value) => String(first(value) ?? "").trim();
const MIN_SIDE = 64; // the renderer makes none smaller (src/core/decode/frame-jobs.js)

function burnedInOf(header) {
  const said = text(header.BurnedInAnnotation).toUpperCase();
  return said === "YES" ? true : said === "NO" ? false : null;
}

export function createPictures({ DV, live, allowed }) {
  const entryOf = () => (live() && DV.studyStore ? DV.studyStore.getEntry(DV.getStudyUid()) : null);
  const headerOf = (entry, i) => DV.findInstanceMetadataInStudy(entry.metadata, i.seriesInstanceUID, i.sopInstanceUID) || {};
  // What tells a content from another one under the same UID; "" for files.
  const versionOf = (i) => {
    const source = DV.studySource;
    if (!source || typeof source.contentVersion !== "function") return "";
    return String(source.contentVersion(i.studyInstanceUID, i.seriesInstanceUID, i.sopInstanceUID) || "");
  };
  const isHere = (i, frame) => DV.studyStore.imageArrived(i, frame);

  // Of a slide, every image that a part of it can be drawn from: its levels, and the channels in files of their own.
  const partsOf = ({ slide }) => (slide.members || slide.levels).filter((i) => i !== slide.label && i !== slide.overview);
  // The version of all of them: the one they share, else the first level's with a digest of them all.
  function slideVersion(series) {
    const all = partsOf(series).map(versionOf);
    const own = versionOf(series.slide.levels[0]);
    if (all.every((version) => version === own)) return own;
    let digest = 0x811c9dc5;
    for (const c of JSON.stringify(all)) digest = Math.imul(digest ^ c.charCodeAt(0), 0x01000193) >>> 0;
    return `${own}+${digest.toString(16)}`;
  }
  // true when any of them says that there is text in its pixels, false when all say that there is none.
  function slideBurnedIn(entry, series) {
    const said = partsOf(series).map((i) => burnedInOf(headerOf(entry, i)));
    return said.includes(true) ? true : said.includes(null) ? null : false;
  }

  function describe(entry, series, i, slide) {
    const header = headerOf(entry, i);
    const version = slide ? slideVersion(series) : versionOf(i);
    return {
      study: entry.studyInstanceUID,
      series: i.seriesInstanceUID,
      sop: i.sopInstanceUID,
      frames: slide ? 1 : DV.getFrameCountForInstance(i),
      columns: Number(first(slide ? header.TotalPixelMatrixColumns : header.Columns)) || 0,
      rows: Number(first(slide ? header.TotalPixelMatrixRows : header.Rows)) || 0,
      modality: text(series.modality).toUpperCase(),
      description: text(series.seriesDescription),
      number: Number(first(i.InstanceNumber)) || null,
      // What the file says about text in the pixels; null: nothing, which is no promise.
      burnedIn: slide ? slideBurnedIn(entry, series) : burnedInOf(header),
      here: slide || isHere(i),
      ...(slide ? { slide: true } : {}),
      ...(version ? { version } : {}),
    };
  }

  function images() {
    const entry = entryOf();
    return ((entry && entry.seriesList) || []).flatMap((series) => {
      const base = series.slide && series.slide.levels && series.slide.levels[0];
      if (series.slide) return base ? [describe(entry, series, base, true)] : [];
      return DV.getSeriesImageInstances(series).map((i) => describe(entry, series, i, false));
    });
  }

  function find(entry, sop) {
    for (const series of (entry && entry.seriesList) || []) {
      const instance = series.slide ? null : DV.getSeriesImageInstances(series).find((i) => i.sopInstanceUID === sop);
      if (instance) return instance;
    }
    return null;
  }

  // A part of a slide, with the same promises.
  async function renderRegion(entry, reference, options, signal) {
    const { sop } = reference;
    const series = ((entry && entry.seriesList) || []).find(({ slide }) => slide && slide.levels && slide.levels[0] && slide.levels[0].sopInstanceUID === sop);
    if (!series) return null;
    const { levels } = series.slide;
    const [version, burnedIn] = [slideVersion(series), slideBurnedIn(entry, series)];
    const isSame = () => slideVersion(series) === version;
    const watched = DV.watchInstances(partsOf(series).map((instance) => ({ entry, instance })));
    try {
      const place = { studyInstanceUID: levels[0].studyInstanceUID, seriesInstanceUID: levels[0].seriesInstanceUID };
      const picture = await drawSlideRegion({ DV, series: place, sop }, reference, options, signal);
      if (!picture || (await watched.outdated())) return null;
      if (signal.aborted || !live() || !allowed("exportImage") || !isSame()) return null;
      return { ...picture, burnedIn, ...(version ? { version } : {}) };
    } finally {
      watched.end();
    }
  }

  async function render(reference, { maxSize, format, window }, signal) {
    const { sop, frame, region } = reference || {};
    const entry = entryOf();
    if (region) return allowed("exportImage") && !signal.aborted ? renderRegion(entry, reference, { maxSize, format, window }, signal) : null;
    const instance = allowed("exportImage") && !signal.aborted ? find(entry, sop) : null;
    const frameIndex = (frame || 1) - 1;
    if (!instance || !(frameIndex >= 0 && frameIndex < DV.getFrameCountForInstance(instance)) || !isHere(instance, frameIndex)) return null;
    const header = headerOf(entry, instance);
    const [columns, rows] = [Number(first(header.Columns)), Number(first(header.Rows))];
    if (!(columns > 0 && rows > 0)) return null;
    const scale = Math.min(1, maxSize / Math.max(columns, rows));
    const version = versionOf(instance);
    const burnedIn = burnedInOf(header);
    // As for a pane's picture: the host may replace, withdraw or correct the image while it is drawn.
    const watched = DV.watchInstances([{ entry, instance }]);
    try {
      const blob = await drawn(instance, { sop, frameIndex, columns, rows, scale, format, window }, signal);
      if (!blob || (await watched.outdated())) return null;
      if (signal.aborted || !live() || !allowed("exportImage") || versionOf(instance) !== version || !isHere(instance, frameIndex)) return null;
      return { ...blob, columns, rows, burnedIn, ...(version ? { version } : {}) };
    } finally {
      watched.end();
    }
  }

  // -> { blob, width, height } or null
  async function drawn(instance, { sop, frameIndex, columns, rows, scale, format, window }, signal) {
    const side = (whole) => Math.max(1, Math.round(whole * scale));
    const source = DV.studySource;
    const request = source.wsRequest("studies.render", {
      studyInstanceUID: instance.studyInstanceUID,
      seriesInstanceUID: instance.seriesInstanceUID,
      sopInstanceUID: sop,
      frameIndex,
      viewportWidth: Math.max(MIN_SIDE, side(columns)),
      viewportHeight: Math.max(MIN_SIDE, side(rows)),
      format,
      priority: "background",
      ...(window ? { windowCenter: window.center, windowWidth: window.width } : {}),
    });
    const cancel = () => source.cancel([request.requestId]);
    signal.addEventListener("abort", cancel, { once: true });
    let answer;
    try {
      answer = await request;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    const type = answer.mimeType || `image/${format}`;
    const blob = new Blob([answer.dataBytes], { type });
    // Its own size, whatever was asked for: positions on it are counted by that.
    const bitmap = await createImageBitmap(blob);
    try {
      const { width, height } = bitmap;
      // A long, narrow image comes stretched to the renderer's smallest side.
      const isStretched = Math.min(width, height) <= MIN_SIDE && Math.abs((width * rows) / (height * columns) - 1) > 0.05;
      if (!isStretched) return { blob, width, height };
      const canvas = new OffscreenCanvas(side(columns), side(rows));
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return { blob: await canvas.convertToBlob({ type, quality: 0.9 }), width: canvas.width, height: canvas.height };
    } finally {
      bitmap.close();
    }
  }

  return { images, render };
}
