// The images of the open study as an extension is told of them, and small pictures of them (docs/viewer.md "Extensions",
// images.list and images.render): for work over many images that no pane shows, such as asking a model about all of them.
//
//   createPictures({ DV, live, allowed }) -> { images, render }
//     images()   [{ study, series, sop, frames, columns, rows, modality, ... }], in the order of the series list
//     render(reference, { maxSize, format, window }, signal) -> Promise<{ blob, width, height, columns, rows } | null>
//                the frame windowed to 8 bits by the source's own renderer, decoded in a worker after everything that a pane
//                waits for, never larger than the image. Pixels only: no text, graphics or measurement. null: it isn't here (yet),
//                can't be shown as one picture (a slide), pictures aren't allowed, or its content was replaced meanwhile
const first = (value) => (Array.isArray(value) ? value[0] : value);
const text = (value) => String(first(value) ?? "").trim();
const MIN_SIDE = 64; // the renderer makes none smaller (src/core/decode/frame-jobs.js)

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

  function describe(entry, series, i, slide) {
    const header = headerOf(entry, i);
    const burned = text(header.BurnedInAnnotation).toUpperCase();
    const version = versionOf(i);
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
      burnedIn: burned === "YES" ? true : burned === "NO" ? false : null,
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

  async function render(reference, { maxSize, format, window }, signal) {
    const { sop, frame } = reference || {};
    const entry = entryOf();
    const instance = allowed("exportImage") && !signal.aborted ? find(entry, sop) : null;
    const frameIndex = (frame || 1) - 1;
    if (!instance || !(frameIndex >= 0 && frameIndex < DV.getFrameCountForInstance(instance)) || !isHere(instance, frameIndex)) return null;
    const header = headerOf(entry, instance);
    const [columns, rows] = [Number(first(header.Columns)), Number(first(header.Rows))];
    if (!(columns > 0 && rows > 0)) return null;
    const scale = Math.min(1, maxSize / Math.max(columns, rows));
    const side = (whole) => Math.max(MIN_SIDE, Math.round(whole * scale));
    const version = versionOf(instance);
    const source = DV.studySource;
    const request = source.wsRequest("studies.render", {
      studyInstanceUID: instance.studyInstanceUID,
      seriesInstanceUID: instance.seriesInstanceUID,
      sopInstanceUID: sop,
      frameIndex,
      viewportWidth: side(columns),
      viewportHeight: side(rows),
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
    // The host may have replaced or withdrawn the image while it was drawn.
    if (signal.aborted || !live() || !allowed("exportImage") || versionOf(instance) !== version || !isHere(instance, frameIndex)) return null;
    const blob = new Blob([answer.dataBytes], { type: answer.mimeType || `image/${format}` });
    // Its own size, whatever was asked for: positions on it are counted by that.
    const bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    bitmap.close();
    return { blob, width, height, columns, rows, ...(version ? { version } : {}) };
  }

  return { images, render };
}
