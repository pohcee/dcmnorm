/**
 * DVMovieSave - Save Movie (docs/viewer.md "Save Movie"): a multi-frame image at a chosen frame rate, or one full turn of a
 * 3D pane's volume. The dialog asks, shows the progress and cancels; the frames are drawn by the viewer's own renderer and
 * encoded in a worker (src/core/movie/movie-encoder.js, globalThis.DVMovieEncoder).
 *
 *   kind(controller)        "turn" (a 3D pane), "frames" (a multi-frame image) or null
 *   canSave(controller)     whether the button is offered: not for a video that has not been opened, or can't be played. A server
 *                           source with the capability `movie` makes a multi-frame image's movie itself (studies.movie);
 *                           anything else is encoded by dcmnorm-wasm, which is only loaded to do it
 *   open(controller)        the dialog. What it will save (image, window, view, size, name) is what the pane has when it opens
 *   isOpen()                the viewer's shortcuts do nothing meanwhile (viewport-grid.js)
 *   close()                 the viewer closes: a movie that is being made is given up
 *   turnPlan(seconds, fps), turnAngle(index, count), defaultRate(controller), checkRate(text), checkSeconds(text)
 *                           the pure parts (test/movie-save.test.js)
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVMovieSave = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const $ = DV.$;
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const MIN_RATE = 0.1;
  const MAX_RATE = 120;
  const MAX_SECONDS = 120;
  const DEFAULT_TURN = Object.freeze({ seconds: 8, rate: 30 });
  // Textures asked for at once: a video's frames are decoded in runs, and a server answers several requests together.
  const BATCH_FRAMES = 12;
  const BATCH_BYTES = 64 * 1024 * 1024;

  function kind(controller) {
    if (!controller || !controller.selectedSeries) return null;
    if (controller.mprController && controller.mprController.active) return controller._isVolumeRendering() ? "turn" : null;
    return controller.getSelectedImageFrameCount() > 1 ? "frames" : null;
  }

  const isLocal = (controller) => controller.drawsStoredImageDirectly();
  // The pane gives each frame an automatic window of its own.
  const autoWindow = (controller) => !!controller.autoWindowLevelActive && !controller.seriesWindowLevelOverride;
  // A server renders the stored image in one window or the file's own, without the pane's inversion and without what lies over it: anything else is drawn here.
  const serverMakes = (controller, what) => what === "frames" && !isLocal(controller) && controller.sourceCan("movie") && !controller.viewerImageState.invert && !autoWindow(controller) && !hasOver(controller);

  // Whether an overlay plane, a map or a segmentation is shown over any frame of the image, or may be: one that isn't read yet.
  function hasOver(controller) {
    const selected = controller.getSelectedImageInstance();
    const { studyInstanceUID: study, seriesInstanceUID: series, sopInstanceUID: sop } = selected;
    if (DV.overlayPlanes && DV.overlayPlanes.canRead && DV.overlayPlanesOf(controller.findInstanceMetadataBySop(series, sop)).some((plane) => DV.overlayPlanes.isOn({ study, series, ...plane }))) return true;
    if (![DV.parametricMaps, DV.segmentations].some((of) => of && of.records(selected.studyInstanceUID).some((r) => r.visible))) return false;
    return overlaysOf(selected, controller.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID) || {}, controller.getSelectedImageFrameCount())
      .some(({ record, isOver }) => record.state !== "ready" || isOver());
  }

  // Those of the study that are shown: {record, isOver(): whether it is on a frame of the image, asked while it is ready}.
  function overlaysOf(selected, metadata, count) {
    const isOver = (of, record) => {
      for (let frame = 0; frame < count; frame++) if (of.isOnImage(record, selected.studyInstanceUID, DV.segmentationImageOf(selected.sopInstanceUID, frame, metadata))) return true;
      return false;
    };
    return [DV.parametricMaps, DV.segmentations].flatMap((of) => (of ? of.records(selected.studyInstanceUID) : [])
      .filter((record) => record.visible && record.state !== "failed" && record.state !== "unshown")
      .map((record) => ({ record, of, isOver: () => isOver(of, record) })));
  }

  const videoStatus = (controller, selected) => controller.source.videoStatus(selected.studyInstanceUID, selected.sopInstanceUID);

  function canSave(controller) {
    const what = kind(controller);
    if (!what || (!root.DVMovieEncoder && !serverMakes(controller, what))) return false;
    const selected = controller.getSelectedImageInstance();
    if (what === "turn" || !controller._isLocalVideo(selected)) return true;
    // Read by the source is not enough (a thumbnail does that): until the pane has taken the stream's own frame count over,
    // the dialog would offer as many frames as the file claims.
    return !!videoStatus(controller, selected) && !root.DVPaneVideo.needsOpen(controller.source, selected.studyInstanceUID, selected);
  }

  // ---- the numbers ----

  const decimal = (text) => Number(String(text).trim().replace(",", "."));

  // 0.1 to 120 frames per second, or null.
  function checkRate(text) {
    const rate = decimal(text);
    return rate >= MIN_RATE && rate <= MAX_RATE ? rate : null;
  }

  function checkSeconds(text) {
    const seconds = decimal(text);
    return seconds >= 0.5 && seconds <= MAX_SECONDS ? seconds : null;
  }

  const readable = (rate) => Number(rate.toPrecision(4));

  // The file's own rate, else the rate that the viewer plays it at. One that no movie can have: the nearest, and rateNote says so.
  function defaultRate(controller) {
    const own = controller.ownFrameRate(controller.getSelectedImageInstance());
    return Math.max(MIN_RATE, Math.min(MAX_RATE, readable(own || controller.playbackFps || 15)));
  }

  function rateNote(controller) {
    const own = controller.ownFrameRate(controller.getSelectedImageInstance());
    return own && checkRate(own) === null
      ? t("The file's own rate is {rate} frames per second, which is outside {min} to {max}.", { rate: readable(own), min: MIN_RATE, max: MAX_RATE })
      : "";
  }

  // One turn: how many frames, and each one's angle. The last is a step before the first, so that the movie loops.
  const turnPlan = (seconds, rate) => Math.max(2, Math.round(seconds * rate));
  const turnAngle = (index, count) => (360 * index) / count;

  // ---- the frames ----

  function canvasOf(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  // 255 minus each colour of RGBA pixels. Not the canvas's ctx.filter: Safari has none.
  function invertPixels(data) {
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
    const colours = new Uint32Array(new Uint8Array([255, 255, 255, 0]).buffer)[0];
    for (let i = 0; i < pixels.length; i++) pixels[i] ^= colours;
    return data;
  }

  // Draws `source` (a canvas or bitmap) as the movie's frame and gives its pixels.
  function reader(width, height, invert, over = null) {
    const ctx = canvasOf(width, height).getContext("2d", { willReadFrequently: true });
    return (source, frameIndex) => {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);
      const { data } = ctx.getImageData(0, 0, width, height);
      if (invert) invertPixels(data);
      if (!over) return data;
      // The segments and overlay planes, in their own colours whether the image is inverted or not.
      ctx.putImageData(new ImageData(data, width, height), 0, 0);
      return over(ctx, frameIndex) ? ctx.getImageData(0, 0, width, height).data : data;
    };
  }

  function damageOf(controller, selected, frameIndex) {
    if (!controller._isLocalVideo(selected)) return null;
    const reason = root.DVPaneVideo.damageOf(videoStatus(controller, selected), frameIndex);
    return reason === null ? null : t("Frame {frame} is damaged ({reason}), so no movie was saved.", { frame: frameIndex + 1, reason });
  }

  // What the pane shows now, for the movie: later changes to the pane don't reach it.
  function holdImage(controller) {
    const selected = controller.getSelectedImageInstance();
    // Only a window that was asked for: without one each frame has its own, and that of the shown frame is not the others'.
    const auto = autoWindow(controller);
    const asked = auto ? null : controller.askedWindow(selected);
    const metadata = controller.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID) || {};
    return {
      selected,
      metadata,
      count: controller.getSelectedImageFrameCount(),
      size: { width: Number(metadata.Columns), height: Number(metadata.Rows) },
      viewport: controller.getViewportSize(),
      window: asked ? { windowCenter: Number(asked.center), windowWidth: Number(asked.width) } : {},
      auto,
      invert: !!controller.viewerImageState.invert,
      ids: { studyInstanceUID: selected.studyInstanceUID, seriesInstanceUID: selected.seriesInstanceUID, sopInstanceUID: selected.sopInstanceUID },
    };
  }

  // Draws the overlay planes, the parametric maps and the segments that are shown over a frame of the image: (ctx, frame) -> whether there are any; ready(frame): once they are read.
  function segmentsOver(selected, metadata, size, count, isInverted) {
    const planes = DV.overlayPlanes;
    const store = DV.segmentations;
    const maps = DV.parametricMaps;
    const imageOf = (frame) => DV.segmentationImageOf(selected.sopInstanceUID, frame, metadata);
    const itemsOf = (of, frame) => (of ? of.shownFor(selected.studyInstanceUID, imageOf(frame)) : []);
    const over = (ctx, frame) => {
      const [under, items] = [itemsOf(maps, frame), itemsOf(store, frame)];
      const where = { toScreen: [1, 0, 0, 1, 0, 0], image: { columns: size.width, rows: size.height } };
      const hasMaps = under.length > 0 && DV.drawMaps(ctx, under, where);
      const hasSegments = items.length > 0 && DV.drawSegments(ctx, items, { ...where, style: store.style });
      const hasPlanes = !!planes && DV.drawOverlayPlanes(ctx, planes.shownFor(selected.studyInstanceUID, metadata, frame), { ...where, isInverted });
      return (hasMaps && DV.drawMapScales(ctx, under, size)) || hasSegments || hasMaps || hasPlanes;
    };
    // Those that are in the movie: known once one is read.
    let unread = overlaysOf(selected, metadata, count);
    const wanted = [];
    const look = () => {
      unread = unread.filter((one) => {
        if (one.record.state === "ready" && one.isOver()) wanted.push(one.record);
        return one.record.state === "listed" || one.record.state === "reading";
      });
    };
    look();
    over.ready = async (frame) => {
      await Promise.all(unread.map(({ of, record }) => of.describe(record)));
      look();
      if (planes) await planes.readyFor(selected.studyInstanceUID, metadata, frame);
      for (const of of [maps, store]) if (of) await of.readyFor(selected.studyInstanceUID, imageOf(frame));
      // It would go from the picture in the middle of the movie.
      const lost = wanted.find((r) => r.visible && r.state === "failed");
      if (lost) throw new Error(t("{name} could not be read, so no movie was saved.", { name: lost.title || t("Parametric map") }));
    };
    return over;
  }

  // A multi-frame image's frames, whole and at their own size, in the window held, inverted if the pane was. They are drawn
  // in a canvas of their own: the pane is not touched. Colour JPEG frames, or an image
  // whose overlay plane the source can't give apart, are rendered by the source, as the pane has them. -> {count, width, height, frame(i) -> Promise<pixels>, close()}
  function imageFrames(controller, { selected, metadata, count, size, window, auto, invert, ids }) {
    const { source } = controller;
    if (controller._isLocalVideo(selected)) {
      const status = videoStatus(controller, selected);
      // Their messages are the dialog's error line.
      if (!status) throw new Error(t("This video has not been read, so no movie was saved."));
      if (status.incomplete) throw new Error(t("This video is incomplete ({why}), so no movie was saved.", { why: status.incomplete }));
    }
    const requests = new Set();
    const ask = (action, payload) => {
      const request = source.wsRequest(action, { ...ids, ...payload, priority: "texture" });
      requests.add(request.requestId);
      const answered = request.finally(() => requests.delete(request.requestId));
      answered.catch(() => {});
      return answered;
    };
    let read = null;
    const over = segmentsOver(selected, metadata, size, count, invert);
    const drawn = (canvas, frameIndex) => {
      if (!read) read = reader(size.width, size.height, invert, over);
      return read(canvas, frameIndex);
    };

    if (DV.vcHasOverlayPlane(metadata, source) || DV.vcColorPassthroughEligible(metadata, source) || typeof DV.GpuVolumeRenderer === "undefined" || !DV.resolveGpuRenderMode()) { // eslint-disable-line no-undef
      return {
        count,
        ...size,
        async frame(frameIndex) {
          const { dataBytes, mimeType } = await ask("studies.render", { frameIndex, viewportWidth: size.width, viewportHeight: size.height, ownSize: true, format: "png", ...window, ...DV.vcWithoutPlanes(source) });
          const bitmap = await createImageBitmap(new Blob([dataBytes], { type: mimeType }));
          await over.ready(frameIndex);
          const pixels = drawn(bitmap, frameIndex);
          bitmap.close();
          return pixels;
        },
        close: () => source.cancel([...requests]),
      };
    }

    const canvas = canvasOf(size.width, size.height);
    const renderer = new DV.GpuVolumeRenderer(canvas); // eslint-disable-line no-undef
    const atOnce = Math.max(1, Math.min(BATCH_FRAMES, Math.floor(BATCH_BYTES / (size.width * size.height * 4))));
    const batches = new Map(); // first frame -> [texture promises]
    const batch = (first) => {
      if (first < count && !batches.has(first)) batches.set(first, Array.from({ length: Math.min(atOnce, count - first) }, (_, i) => ask("studies.imageTexture", { frameIndex: first + i })));
      return batches.get(first);
    };
    return {
      count,
      ...size,
      async frame(frameIndex) {
        const first = frameIndex - (frameIndex % atOnce);
        const asked = batch(first);
        batch(first + atOnce);
        batches.delete(first - atOnce);
        const { texture, dataBytes } = await asked[frameIndex - first];
        const damage = damageOf(controller, selected, frameIndex);
        if (damage) throw new Error(damage);
        await renderer.uploadFrameTextureAuto(texture, dataBytes);
        renderer.useCanvasSize();
        // The grey shader reads between two samples at the centre of each pixel; half a sample on, it reads the sample itself.
        const zoom = size.width / texture.width;
        const pan = renderer.frameMeta.isColor ? 0 : 0.5 * zoom;
        renderer.drawFrame({ zoom, panX: pan, panY: pan, ...((auto && renderer.computeAutoWindow({ kind: "frame" })) || window) });
        await over.ready(frameIndex);
        return drawn(canvas, frameIndex);
      },
      close() {
        source.cancel([...requests]);
        renderer.dispose();
      },
    };
  }

  // One turn of the pane's volume, drawn by the pane itself and as large as the pane was: what the reader sees, from the view
  // that they chose (MprController.holdVolumeView). close() gives the pane its own view back.
  function turnFrames(view, invert, { seconds, rate, axis }) {
    const { width, height } = view;
    const count = turnPlan(seconds, rate);
    const read = reader(width, height, invert, (ctx) => DV.drawMapScales(ctx, view.maps, { width, height }));
    return { count, width, height, frame: async (index) => read(view.draw(axis, turnAngle(index, count))), close: () => view.restore() };
  }

  // Encodes `frames` in order. `report(done, count)` after each; `signal` (AbortSignal) ends it with code CANCELLED.
  async function encode(frames, rate, { report, signal, encoder = root.DVMovieEncoder }) {
    let movie = null;
    const stop = () => movie && movie.cancel();
    const check = () => {
      if (signal.aborted) throw Object.assign(new Error("Save Movie was cancelled"), { code: "CANCELLED" });
    };
    signal.addEventListener("abort", stop);
    try {
      check();
      movie = await encoder.create({ width: frames.width, height: frames.height, frameRate: rate, format: "mp4", signal });
      for (let i = 0; i < frames.count; i++) {
        check();
        const pixels = await frames.frame(i);
        check();
        await movie.add(pixels);
        report(i + 1, frames.count);
      }
      const bytes = await movie.finish();
      movie = null;
      return bytes;
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      frames.close();
    }
  }

  // The server's own rendering, for a movie that it makes.
  async function serverPreview(controller, { ids, viewport, window }) {
    const { dataBytes, mimeType } = await controller.source.wsRequest("studies.render", { ...ids, frameIndex: 0, viewportWidth: viewport.width, viewportHeight: viewport.height, ...window });
    return createImageBitmap(new Blob([dataBytes], { type: mimeType }));
  }

  async function serverMovie(controller, { ids, viewport, window }, rate, signal) {
    const request = controller.source.wsRequest("studies.movie", { ...ids, viewportWidth: viewport.width, viewportHeight: viewport.height, fps: rate, ...window });
    const cancel = () => controller.source.cancel([request.requestId]);
    signal.addEventListener("abort", cancel);
    try {
      const { dataBytes } = await request;
      if (!(dataBytes instanceof Uint8Array) || dataBytes.length === 0) throw new Error(t("The server sent no movie"));
      return dataBytes;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  function fileName(controller, what) {
    const series = controller.selectedSeries;
    const label = (series && series.seriesDescription) || `series-${controller.seriesIndex + 1}`;
    return `${label}-${what === "turn" ? "3d" : "cine"}.mp4`;
  }

  function download(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---- the dialog ----

  function dialogHtml() {
    const e = DV.escapeHtml;
    const closeLabel = e(t("Close"));
    return `<div class="modal fade" tabindex="-1" role="dialog" id="movie-save-modal" aria-labelledby="movie-save-title" data-backdrop="static">
    <div class="modal-dialog movie-save-dialog" role="document"><form class="modal-content" novalidate>
      <div class="modal-header"><button type="button" class="close" data-dismiss="modal" aria-label="${closeLabel}">&times;</button>
        <h4 class="modal-title" id="movie-save-title">${e(t("Save Movie"))}</h4></div>
      <div class="modal-body">
        <canvas class="movie-save-preview" role="img" aria-label="${e(t("The movie's first frame"))}" hidden></canvas>
        <p class="movie-save-contents"></p>
        <fieldset>
          <div class="form-group movie-save-turn"><label for="movie-save-axis">${e(t("Turn the volume"))}</label>
            <select class="form-control input-sm" id="movie-save-axis">
              <option value="vertical">${e(t("Left to right (vertical axis)"))}</option>
              <option value="horizontal">${e(t("Top to bottom (horizontal axis)"))}</option>
            </select></div>
          <div class="form-group movie-save-turn"><label for="movie-save-seconds">${e(t("Seconds for one turn"))}</label>
            <input type="text" inputmode="decimal" class="form-control input-sm" id="movie-save-seconds" autocomplete="off"></div>
          <div class="form-group"><label for="movie-save-rate">${e(t("Frames per second"))}</label>
            <input type="text" inputmode="decimal" class="form-control input-sm" id="movie-save-rate" autocomplete="off" aria-describedby="movie-save-rate-note">
            <p class="help-block movie-save-rate-note" id="movie-save-rate-note"></p></div>
        </fieldset>
        <p class="help-block movie-save-summary"></p>
        <div class="sr-only movie-save-status" role="status"></div>
        <div class="movie-save-progress" hidden><progress max="1" aria-label="${e(t("Saving the movie"))}"></progress></div>
        <div class="alert alert-danger movie-save-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer"><button type="button" class="btn btn-default movie-save-cancel" data-dismiss="modal">${e(t("Cancel"))}</button>
        <button type="submit" class="btn btn-primary movie-save-ok">${e(t("Save"))}</button></div>
    </form></div></div>`;
  }

  function lengthText(count, rate) {
    const seconds = Math.round((count / rate) * 10) / 10;
    return seconds === 1 ? t("{count} frames, {seconds} second", { count, seconds }) : t("{count} frames, {seconds} seconds", { count, seconds });
  }

  const contentsText = (what) =>
    what === "turn"
      ? t("The movie shows one turn of the volume from the view, window and crop that are set now. Measurements, annotations and the text around the picture are not in it.")
      : t("The movie shows the whole image in the window that is set now. Zoom, pan, rotation, flips, measurements and annotations are not in it. Text that is part of the image is, such as a name or a date.");

  const isOpen = () => typeof document !== "undefined" && !!DV.byId("movie-save-modal");
  let closeOpen = null; // ends the dialog that is open
  const close = () => closeOpen && closeOpen();

  function open(controller) {
    const what = kind(controller);
    if (!what || isOpen()) return null;
    if (!canSave(controller)) {
      DV.setStatusText(t("This video can't be saved as a movie: it has not been read, or it can't be played here.")); // eslint-disable-line no-undef
      return null;
    }
    const turn = what === "turn";
    const played = !!controller.playbackTimer;
    controller.stopMultiframePlayback();
    const view = turn ? controller.mprController.holdVolumeView() : null;
    if (turn && !view) {
      DV.setStatusText(t("The volume is still being made. Save Movie works once it is shown.")); // eslint-disable-line no-undef
      return null;
    }
    const held = turn ? null : holdImage(controller);
    const invert = !!controller.viewerImageState.invert;
    const name = fileName(controller, what);
    const here = !serverMakes(controller, what);
    const opener = DV.focused();
    const watched = DV.watchPicture(controller);
    const $m = $(dialogHtml());
    const abort = new AbortController();
    let running = false;

    const $error = $m.find(".movie-save-error");
    const $summary = $m.find(".movie-save-summary");
    const $bar = $m.find("progress");
    // For screen readers. Not the summary itself: while a movie is made that changes with every frame.
    const say = (text) => $m.find(".movie-save-status").text(text);
    const showError = (text) => $error.text(text || "").prop("hidden", !text);
    const asked = () => ({
      rate: checkRate($m.find("#movie-save-rate").val()),
      seconds: turn ? checkSeconds($m.find("#movie-save-seconds").val()) : null,
      axis: $m.find("#movie-save-axis").val(),
    });
    const framesOf = (settings) => (turn ? turnFrames(view, invert, settings) : imageFrames(controller, held));
    const summarize = () => {
      const { rate, seconds } = asked();
      const known = rate && (!turn || seconds);
      $summary.text(known ? lengthText(turn ? turnPlan(seconds, rate) : held.count, rate) : "");
      showError(null);
    };

    // The first frame, made as the movie's are.
    const preview = async () => {
      const show = (source, width, height) => {
        const canvas = $m.find(".movie-save-preview")[0];
        Object.assign(canvas, { width, height });
        if (source.data) canvas.getContext("2d").putImageData(source, 0, 0);
        else canvas.getContext("2d").drawImage(source, 0, 0);
        canvas.hidden = false;
      };
      if (!here) {
        const bitmap = await serverPreview(controller, held);
        show(bitmap, bitmap.width, bitmap.height);
        return;
      }
      const frames = framesOf({ ...DEFAULT_TURN, axis: "vertical" });
      try {
        show(new ImageData(await frames.frame(0), frames.width, frames.height), frames.width, frames.height);
      } finally {
        frames.close();
      }
    };

    $m.find(".movie-save-contents").text(contentsText(what));
    $m.find(".movie-save-turn").toggle(turn);
    $m.find("#movie-save-rate").val(String(turn ? DEFAULT_TURN.rate : defaultRate(controller)));
    $m.find(".movie-save-rate-note").text(turn ? "" : rateNote(controller)).toggle(!turn && !!rateNote(controller));
    $m.find("#movie-save-seconds").val(String(DEFAULT_TURN.seconds));
    $m.on("input change", "input, select", () => {
      summarize();
      say($summary.text());
    });
    // Keys stay in the dialog, wherever in the viewer the focus is: the viewer's shortcuts are on the document.
    // Bootstrap closes the dialog on Escape from its own handler, when the focus is in it.
    $m.on("keydown", (event) => event.stopPropagation());
    const onKey = (event) => {
      if ($m[0].contains(event.target) || !DV.eventElement(event)) return;
      event.stopImmediatePropagation();
      if (event.key === "Escape") $m.modal("hide");
    };
    document.addEventListener("keydown", onKey, true);
    closeOpen = () => {
      abort.abort();
      watched.end();
      document.removeEventListener("keydown", onKey, true);
      closeOpen = null;
    };
    // Cancel, the cross and Escape all end a movie that is being made.
    $m.on("hide.bs.modal", () => abort.abort());
    $m.on("hidden.bs.modal", () => {
      close();
      $m.remove();
      if (controller.destroyed) return;
      // On a narrow toolbar the button is in the More menu, which has closed.
      const back = [opener, DV.byId("btn-save-movie"), DV.byId("btn-toolbar-more")]
        .find((el) => el && el !== document.body && el.isConnected && el.getClientRects().length);
      if (back) back.focus();
      if (played && held && controller.getSelectedImageInstance() === held.selected) controller.startMultiframePlayback();
    });
    $m.on("shown.bs.modal", () => {
      if (!DV.hasFocus($m)) return; // the reader is in a field of the page's
      // Bootstrap has just given the dialog itself the focus, also when Save was pressed before it was all there.
      if (running) $m.find(".movie-save-cancel").trigger("focus");
      else $m.find(turn ? "#movie-save-axis" : "#movie-save-rate").trigger("focus").trigger("select");
    });

    $m.find("form").on("submit", async (event) => {
      event.preventDefault();
      if (running) return;
      const { rate, seconds, axis } = asked();
      if (turn && !seconds) return showError(t("A turn takes 0.5 to {max} seconds.", { max: MAX_SECONDS }));
      if (!rate) return showError(t("The frame rate is a number from {min} to {max}.", { min: MIN_RATE, max: MAX_RATE }));
      running = true;
      showError(null);
      $m.find(".movie-save-cancel").trigger("focus"); // what has the focus now is about to be disabled
      $m.find("fieldset, .movie-save-ok").prop("disabled", true);
      $m.find(".movie-save-progress").prop("hidden", false);
      $bar.removeAttr("value");
      try {
        let bytes;
        if (here) {
          const frames = framesOf({ seconds, rate, axis });
          say(t("Saving {count} frames", { count: frames.count }));
          const report = (done, count) => {
            $bar.val(done / count);
            $summary.text(done < count ? t("Frame {done} of {count}", { done, count }) : t("Finishing"));
          };
          bytes = await encode(frames, rate, { report, signal: abort.signal });
        } else {
          $summary.text(t("The server is making the movie"));
          say($summary.text());
          bytes = await serverMovie(controller, held, rate, abort.signal);
        }
        const why = abort.signal.aborted ? "" : await watched.outdated();
        if (abort.signal.aborted) return;
        if (!why) download(bytes, name);
        DV.setStatusText(why ? t("Not saved: {why}", { why }) : t("Movie saved")); // eslint-disable-line no-undef
        $m.modal("hide");
      } catch (error) {
        if (abort.signal.aborted) return;
        console.warn("[viewer] Save Movie failed", error);
        running = false;
        $m.find("fieldset, .movie-save-ok").prop("disabled", false);
        $m.find(".movie-save-progress").prop("hidden", true);
        summarize();
        showError((error && error.message) || t("The movie could not be made"));
      }
    });

    $("body").append($m);
    summarize();
    preview().catch((error) => {
      // What keeps the first frame from being made keeps the movie from it too: said now rather than after Save.
      if (!abort.signal.aborted && !running) showError((error && error.message) || t("The first frame could not be made"));
    });
    $m.modal("show");
    return $m;
  }

  return Object.freeze({ kind, canSave, open, isOpen, close, turnPlan, turnAngle, defaultRate, checkRate, checkSeconds, invertPixels, encode, framesForTest: (controller) => imageFrames(controller, holdImage(controller)) });
});
