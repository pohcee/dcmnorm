// Pure static ES module demo for dcmnorm-wasm (zero build step).
// Works both locally (bindings/wasm/demo/ -> ../pkg/) and on GitHub Pages (./pkg/).

const MPR_VIEWS = ["axial", "sagittal", "coronal"];
const MPR_COLORS = { axial: "#60a5fa", sagittal: "#4ade80", coronal: "#fbbf24" };
const MPR_MAX_DIM = 512;

const state = {
  wasm: null,
  syntaxes: [],
  fileName: null,
  bytes: null,
  instance: null,
  meta: null,
  activeMode: "single",

  lastJson: null,
  lastJsonFormat: "flat",
  lastRenderUrl: null,
  lastRenderFrame: null,
  lastEditedBytes: null,
  lastTranscodedBytes: null,
  lastTranscodeUid: null,

  // Cine player state
  cine: {
    playing: false,
    frameIndex: 0,
    rafId: null,
    lastStepTs: 0,
    accumMs: 0,
    cache: new Map(), // frameIndex -> { imageData, width, height }
    cacheOrder: [],
    maxCacheFrames: 256,
    renderGen: 0,
  },

  // WSI full-slide viewer state
  wsi: {
    renderGen: 0,
    rendered: false,
    scaleToCanvas: 1,
    zoom: 1,
    panX: 0,
    panY: 0,
    dragging: false,
    dragStartX: 0,
    dragStartY: 0,
    panStartX: 0,
    panStartY: 0,
  },

  // Volumetric MPR state
  mpr: {
    volume: null,
    info: null,
    planes: {}, // view -> MprPlaneInfo
    depthsMm: { axial: 0, sagittal: 0, coronal: 0 },
    crosshairWorld: null, // [x, y, z] in patient LPS mm
    draggingView: null,
    buildGen: 0,
  },
};

const $ = (id) => document.getElementById(id);

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimeSec(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

function showError(msg) {
  const el = $("global-error");
  if (!msg) {
    el.textContent = "";
    el.classList.add("hidden");
  } else {
    el.textContent = msg;
    el.classList.remove("hidden");
  }
}

function downloadBytes(bytes, filename, mimeType = "application/dicom") {
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadWasmModule() {
  const errors = [];
  for (const candidate of ["./pkg/dcmnorm_wasm.js", "../pkg/dcmnorm_wasm.js"]) {
    try {
      const mod = await import(candidate);
      await mod.default();
      return mod;
    } catch (err) {
      errors.push(`${candidate}: ${err?.message || err}`);
    }
  }
  throw new Error(
    `Failed to load dcmnorm_wasm.js. Build the WASM bundle first (cd bindings/wasm && npm run build).\n${errors.join("\n")}`,
  );
}

async function fetchSample(name) {
  for (const base of ["./samples/", "../../../test/files/"]) {
    try {
      const resp = await fetch(`${base}${name}`);
      if (resp.ok) {
        return new Uint8Array(await resp.arrayBuffer());
      }
    } catch (_) {
      // Try next location.
    }
  }
  throw new Error(
    `Sample '${name}' not found. If running locally, serve the repository root via 'npm run demo' in bindings/wasm/.`,
  );
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale3(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function initTabs() {
  const tabs = document.querySelectorAll(".tab");
  const panels = document.querySelectorAll(".tab-panel");
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const target = tab.dataset.tab;
      tabs.forEach((t) => {
        const active = t === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      panels.forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
      if (target !== "render") {
        stopCinePlayback();
      }
    });
  }
}

function renderCodecTable() {
  const query = $("codec-search").value.trim().toLowerCase();
  const pixelOnly = $("codec-pixel-only").checked;
  const tbody = $("codec-table-body");

  const filtered = state.syntaxes.filter((ts) => {
    if (pixelOnly && !ts.canDecodePixelData && !ts.canEncodePixelData) return false;
    if (!query) return true;
    return ts.uid.toLowerCase().includes(query) || ts.name.toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No matching transfer syntaxes.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(
      (ts) => `
      <tr>
        <td>${ts.uid}</td>
        <td>${ts.name}</td>
        <td class="${ts.encapsulatedPixelData ? "yes" : "no"}">${ts.encapsulatedPixelData ? "Yes" : "Native"}</td>
        <td class="${ts.canReadDataset && ts.canWriteDataset ? "yes" : "no"}">${ts.canReadDataset ? "R" : "—"}/${ts.canWriteDataset ? "W" : "—"}</td>
        <td class="${ts.canDecodePixelData ? "yes" : "no"}">${ts.canDecodePixelData ? "Yes" : (ts.encapsulatedPixelData ? "No" : "Native")}</td>
        <td class="${ts.canEncodePixelData ? "yes" : "no"}">${ts.canEncodePixelData ? "Yes" : (ts.encapsulatedPixelData ? "No" : "Native")}</td>
      </tr>`,
    )
    .join("");
}

function populateTranscodeSelect() {
  const select = $("transcode-target");
  const targets = state.syntaxes.filter(
    (ts) => ts.canWriteDataset && (!ts.encapsulatedPixelData || ts.canEncodePixelData),
  );
  select.innerHTML = targets
    .map(
      (ts) =>
        `<option value="${ts.uid}" ${ts.uid === "1.2.840.10008.1.2.1" ? "selected" : ""}>${ts.name} (${ts.uid})</option>`,
    )
    .join("");
}

function cleanupLoadedResources() {
  stopCinePlayback();
  state.cine.renderGen += 1;
  state.cine.cache.clear();
  state.cine.cacheOrder = [];

  state.wsi.renderGen += 1;
  state.wsi.rendered = false;

  state.mpr.buildGen += 1;
  if (state.mpr.volume) {
    try {
      state.mpr.volume.free();
    } catch (_) {}
    state.mpr.volume = null;
  }
  state.mpr.info = null;
  state.mpr.planes = {};
  state.mpr.crosshairWorld = null;

  if (state.instance) {
    try {
      state.instance.free();
    } catch (_) {}
    state.instance = null;
  }
  state.meta = null;
}

function updateRendererModeButtons() {
  const meta = state.meta;
  const hasPixels = Boolean(meta && meta.rows > 0 && meta.columns > 0);
  const hasCine = Boolean(hasPixels && meta.numberOfFrames > 1);
  const hasWsi = Boolean(meta && meta.isWsi && meta.wsiLayout && meta.numberOfFrames > 1);
  const hasMpr = Boolean((meta && meta.canBuildVolume) || state.mpr.volume);

  $("mode-btn-single").disabled = !hasPixels;
  $("mode-btn-cine").disabled = !hasCine;
  $("mode-btn-wsi").disabled = !hasWsi;
  $("mode-btn-mpr").disabled = !hasMpr;

  $("mode-meta-cine").textContent = hasCine
    ? meta.frameRateFps
      ? `${meta.frameRateFps.toFixed(1)} fps`
      : `${meta.numberOfFrames}f`
    : "";
  $("mode-meta-wsi").textContent = hasWsi
    ? `${meta.wsiLayout.tileCols}×${meta.wsiLayout.tileRows} · ${meta.wsiLayout.tiles.length}t`
    : "";
  $("mode-meta-mpr").textContent = hasMpr
    ? state.mpr.info
      ? `${state.mpr.info.cols}×${state.mpr.info.rows}×${state.mpr.info.numSlices}`
      : `${meta?.numberOfFrames || ""}z`
    : "";
}

function setActiveRendererMode(mode) {
  if (mode !== "cine") {
    stopCinePlayback();
  }
  state.activeMode = mode;

  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  }
  for (const m of ["single", "cine", "wsi", "mpr"]) {
    $(`renderer-${m}`).classList.toggle("hidden", m !== mode);
  }

  const hints = {
    single: "Single-frame PNG/JPEG inspection with windowing, LUT, and ICC controls.",
    cine: "Multi-frame cine loop playback (Space = play/pause, ←/→ = step).",
    wsi: "Full-slide WSI canvas compositing all frames (drag to pan, scroll to zoom).",
    mpr: "3-plane Axial / Sagittal / Coronal MPR (scroll wheel or drag crosshairs).",
  };
  $("renderer-hint").textContent = hints[mode] || "";

  if (mode === "single") {
    if (state.meta && state.meta.rows > 0 && state.meta.columns > 0) {
      runRender();
    }
  } else if (mode === "cine") {
    initCineView();
  } else if (mode === "wsi") {
    if (!state.wsi.rendered) {
      renderWsiFullSlide();
    } else {
      fitWsiToStage();
    }
  } else if (mode === "mpr") {
    ensureAndRenderMpr();
  }
}

function setFileLoaded(name, bytes) {
  cleanupLoadedResources();
  showError(null);

  state.fileName = name;
  state.bytes = bytes;
  state.lastEditedBytes = null;
  state.lastTranscodedBytes = null;
  $("btn-edit-load").disabled = true;
  $("btn-edit-download").disabled = true;
  $("btn-transcode-download").disabled = true;
  $("edit-output").classList.add("hidden");
  $("transcode-result").classList.add("hidden");

  const t0 = performance.now();
  const valid = state.wasm.checkDicom(bytes);
  const checkMs = performance.now() - t0;

  $("file-banner").classList.remove("hidden");
  $("file-name").textContent = name;
  $("meta-size").textContent = formatBytes(bytes.length);

  const badge = $("file-valid-badge");
  badge.textContent = valid ? "Valid DICOM" : "Invalid DICOM";
  badge.className = `badge ${valid ? "badge-ok" : "badge-err"}`;
  $("file-timing").textContent = `checked in ${checkMs.toFixed(1)} ms`;

  const rendererBadge = $("file-renderer-badge");
  rendererBadge.classList.add("hidden");

  const enableActions = valid;
  $("btn-render").disabled = !enableActions;
  $("btn-json-run").disabled = !enableActions;
  $("btn-edit-apply").disabled = !enableActions;
  $("btn-transcode").disabled = !enableActions;

  if (!valid) {
    $("meta-modality").textContent = "—";
    $("meta-dims").textContent = "—";
    $("meta-frames").textContent = "—";
    $("meta-ts").textContent = "—";
    updateRendererModeButtons();
    setActiveRendererMode("single");
    $("render-preview").classList.add("hidden");
    $("render-placeholder").classList.remove("hidden");
    $("render-placeholder").textContent = "File is not a recognized DICOM object.";
    $("json-output").textContent = "File is not a recognized DICOM object.";
    return;
  }

  try {
    state.instance = new state.wasm.DicomInstance(bytes);
    const meta = state.instance.metadata();
    state.meta = meta;

    const tsUid = meta.transferSyntaxUid || "Unknown";
    const tsInfo = state.syntaxes.find((s) => s.uid === tsUid);

    $("meta-modality").textContent = meta.modality || "—";
    if (meta.isWsi && meta.wsiLayout) {
      $("meta-dims").textContent =
        `${meta.wsiLayout.totalWidth} × ${meta.wsiLayout.totalHeight} (tiles ${meta.columns}×${meta.rows})`;
    } else if (meta.rows > 0 && meta.columns > 0) {
      $("meta-dims").textContent = `${meta.columns} × ${meta.rows}`;
    } else {
      $("meta-dims").textContent = "No pixel data";
    }

    if (meta.numberOfFrames > 1 && meta.frameRateFps) {
      $("meta-frames").textContent = `${meta.numberOfFrames} @ ${meta.frameRateFps.toFixed(1)} fps`;
    } else {
      $("meta-frames").textContent = String(meta.numberOfFrames || 0);
    }
    $("meta-ts").textContent = tsInfo ? `${tsInfo.name} (${tsUid})` : tsUid;

    const frameInput = $("render-frame-index");
    frameInput.value = "0";
    frameInput.max = String(Math.max(0, (meta.numberOfFrames || 1) - 1));
    $("frame-count-hint").textContent =
      meta.numberOfFrames > 1 ? `(0–${meta.numberOfFrames - 1})` : "(0)";

    const badgeLabels = {
      wsi: `Auto: WSI Slide (${meta.wsiLayout?.tiles?.length || meta.numberOfFrames} tiles)`,
      mpr: "Auto: 3D Volumetric MPR",
      cine: `Auto: Cine (${meta.frameRateFps?.toFixed(1) || "?"} fps)`,
      single: "Single Frame",
      none: "No Pixel Data",
    };
    rendererBadge.textContent = badgeLabels[meta.recommendedRenderer] || "";
    rendererBadge.classList.remove("hidden");

    updateRendererModeButtons();
    runJsonInspect();

    if (meta.recommendedRenderer === "none") {
      setActiveRendererMode("single");
      $("render-preview").classList.add("hidden");
      $("render-placeholder").classList.remove("hidden");
      $("render-placeholder").textContent =
        "This DICOM instance has no image pixel data (e.g. Structured Report / PDF).";
      $("render-stats").textContent = "";
      $("btn-render-download").disabled = true;
    } else {
      setActiveRendererMode(meta.recommendedRenderer);
    }
  } catch (err) {
    showError(`Failed to inspect DICOM metadata: ${err?.message || err}`);
  }
}

async function setMultiFilesLoaded(files) {
  cleanupLoadedResources();
  showError(null);

  const buffers = [];
  let totalBytes = 0;
  for (const file of files) {
    const arr = new Uint8Array(await file.arrayBuffer());
    if (state.wasm.checkDicom(arr)) {
      buffers.push(arr);
      totalBytes += arr.length;
    }
  }

  if (buffers.length === 0) {
    showError("None of the dropped files were recognized as valid DICOM objects.");
    return;
  }
  if (buffers.length === 1) {
    setFileLoaded(files[0].name, buffers[0]);
    return;
  }

  // Keep the first file for JSON/Edit/Transcode tabs, and assemble all files into a 3D MPR volume!
  state.fileName = `${files.length} DICOM slices (${files[0].name} …)`;
  state.bytes = buffers[0];

  $("file-banner").classList.remove("hidden");
  $("file-name").textContent = state.fileName;
  $("meta-size").textContent = formatBytes(totalBytes);
  const badge = $("file-valid-badge");
  badge.textContent = `${buffers.length} Valid DICOM Files`;
  badge.className = "badge badge-ok";

  $("btn-render").disabled = false;
  $("btn-json-run").disabled = false;
  $("btn-edit-apply").disabled = false;
  $("btn-transcode").disabled = false;

  try {
    state.instance = new state.wasm.DicomInstance(buffers[0]);
    state.meta = state.instance.metadata();
    runJsonInspect();

    const t0 = performance.now();
    state.mpr.volume = state.wasm.buildVolumeFromFiles(buffers);
    const buildMs = performance.now() - t0;
    state.mpr.info = state.mpr.volume.info();

    $("file-timing").textContent = `volume built in ${buildMs.toFixed(0)} ms`;
    $("meta-modality").textContent = state.mpr.info.modality || state.meta.modality || "—";
    $("meta-dims").textContent =
      `${state.mpr.info.cols} × ${state.mpr.info.rows} × ${state.mpr.info.numSlices}`;
    $("meta-frames").textContent = `${state.mpr.info.numSlices} slices`;
    const tsUid = state.meta.transferSyntaxUid || "Unknown";
    const tsInfo = state.syntaxes.find((s) => s.uid === tsUid);
    $("meta-ts").textContent = tsInfo ? `${tsInfo.name} (${tsUid})` : tsUid;

    const rendererBadge = $("file-renderer-badge");
    rendererBadge.textContent = `Auto: 3D Volumetric MPR (${state.mpr.info.numSlices} slices)`;
    rendererBadge.classList.remove("hidden");

    updateRendererModeButtons();
    setActiveRendererMode("mpr");
  } catch (err) {
    showError(`Could not build a 3D MPR volume from the ${buffers.length} files: ${err?.message || err}`);
    setFileLoaded(files[0].name, buffers[0]);
  }
}

// =============================================================================
// Renderer 1: Single Frame
// =============================================================================

function runRender() {
  if (!state.instance || !state.wasm) return;
  showError(null);

  const opts = {
    format: $("render-format").value,
    frameIndex: Number($("render-frame-index").value) || 0,
    jpegQuality: Number($("render-quality").value) || 90,
    applyModalityLut: $("render-modality-lut").checked,
    applyVoiLut: $("render-voi-lut").checked,
    applyIccProfile: $("render-icc").checked,
    pad: $("render-pad").checked,
  };

  const maxSize = Number($("render-max-size").value);
  if (maxSize > 0) opts.scaleMaxSize = maxSize;

  const wc = $("render-wc").value.trim();
  const ww = $("render-ww").value.trim();
  if (wc !== "" && ww !== "") {
    opts.windowCenter = Number(wc);
    opts.windowWidth = Number(ww);
  }

  try {
    const t0 = performance.now();
    const frame = state.instance.renderFrame(opts);
    const ms = performance.now() - t0;

    if (state.lastRenderUrl) URL.revokeObjectURL(state.lastRenderUrl);
    const blob = new Blob([frame.data], { type: frame.mimeType });
    const url = URL.createObjectURL(blob);
    state.lastRenderUrl = url;
    state.lastRenderFrame = frame;

    const img = $("render-preview");
    img.src = url;
    img.classList.remove("hidden");
    $("render-placeholder").classList.add("hidden");
    $("btn-render-download").disabled = false;
    $("render-stats").textContent =
      `Rendered frame ${opts.frameIndex} (${frame.width}×${frame.height}, ${frame.mimeType}, ${formatBytes(frame.data.length)}) in ${ms.toFixed(1)} ms`;
  } catch (err) {
    $("render-preview").classList.add("hidden");
    $("render-placeholder").classList.remove("hidden");
    $("render-placeholder").textContent = `Render error: ${err?.message || err}`;
    $("render-stats").textContent = "";
    $("btn-render-download").disabled = true;
  }
}

// =============================================================================
// Renderer 2: Cine Multiframe Player
// =============================================================================

function getCineRenderOpts(frameIndex) {
  const opts = {
    frameIndex,
    applyModalityLut: $("cine-modality-lut").checked,
    applyVoiLut: $("cine-voi-lut").checked,
    applyIccProfile: $("cine-icc").checked,
  };
  const wc = $("cine-wc").value.trim();
  const ww = $("cine-ww").value.trim();
  if (wc !== "" && ww !== "") {
    opts.windowCenter = Number(wc);
    opts.windowWidth = Number(ww);
  }
  return opts;
}

function getCineFrameDurationMs(frameIndex) {
  const speed = Number($("cine-speed").value) || 1;
  const userFps = Number($("cine-fps").value);
  const detectedFps = state.meta?.frameRateFps;

  // Use per-frame FrameTimeVector when user hasn't overridden FPS away from the DICOM value.
  if (
    state.meta?.frameTimesMs &&
    state.meta.frameTimesMs.length > frameIndex &&
    (!detectedFps || Math.abs(userFps - detectedFps) < 0.05)
  ) {
    return Math.max(8, state.meta.frameTimesMs[frameIndex] / speed);
  }
  const fps = Math.max(1, Math.min(120, userFps || detectedFps || 15));
  return 1000 / (fps * speed);
}

function getCineTotalDurationSec() {
  const count = state.meta?.numberOfFrames || 1;
  const userFps = Math.max(1, Number($("cine-fps").value) || state.meta?.frameRateFps || 15);
  return count / userFps;
}

function getCineFrameImageData(frameIndex) {
  const cached = state.cine.cache.get(frameIndex);
  if (cached) return { ...cached, fromCache: true, decodeMs: 0 };

  const t0 = performance.now();
  const rgba = state.instance.renderFrameRgba(getCineRenderOpts(frameIndex));
  const decodeMs = performance.now() - t0;
  const imageData = new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height);
  const entry = { imageData, width: rgba.width, height: rgba.height };

  state.cine.cache.set(frameIndex, entry);
  state.cine.cacheOrder.push(frameIndex);
  if (state.cine.cacheOrder.length > state.cine.maxCacheFrames) {
    const oldest = state.cine.cacheOrder.shift();
    state.cine.cache.delete(oldest);
  }
  return { ...entry, fromCache: false, decodeMs };
}

function drawCineFrame(frameIndex) {
  if (!state.instance || !state.meta) return;
  const count = state.meta.numberOfFrames;
  const idx = ((frameIndex % count) + count) % count;
  state.cine.frameIndex = idx;

  try {
    const { imageData, width, height, fromCache, decodeMs } = getCineFrameImageData(idx);
    const canvas = $("cine-canvas");
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    ctx.putImageData(imageData, 0, 0);

    $("cine-scrubber").value = String(idx);
    const fps = Math.max(1, Number($("cine-fps").value) || state.meta.frameRateFps || 15);
    const speed = Number($("cine-speed").value) || 1;
    const totalSec = getCineTotalDurationSec();
    const curSec = idx / fps;

    $("cine-hud-frame").textContent = `Frame ${idx + 1} / ${count}`;
    $("cine-hud-time").textContent =
      `${(fps * speed).toFixed(1)} fps · ${formatTimeSec(curSec)} / ${formatTimeSec(totalSec)}`;
    $("cine-stats").textContent = fromCache
      ? `Cached (${state.cine.cache.size}/${count} frames buffered)`
      : `Decoded frame ${idx + 1} in ${decodeMs.toFixed(1)} ms (${state.cine.cache.size}/${count} buffered)`;
  } catch (err) {
    stopCinePlayback();
    showError(`Cine frame ${idx} failed to render: ${err?.message || err}`);
  }
}

function startCinePlayback() {
  if (!state.instance || !state.meta || state.meta.numberOfFrames < 2) return;
  if (state.cine.playing) return;
  state.cine.playing = true;
  state.cine.lastStepTs = performance.now();
  state.cine.accumMs = 0;
  $("btn-cine-play").textContent = "⏸ Pause";

  const gen = state.cine.renderGen;
  const tick = (now) => {
    if (!state.cine.playing || state.cine.renderGen !== gen) return;
    const dt = Math.min(250, Math.max(0, now - state.cine.lastStepTs));
    state.cine.lastStepTs = now;
    state.cine.accumMs += dt;

    const frameDur = getCineFrameDurationMs(state.cine.frameIndex);
    if (state.cine.accumMs >= frameDur) {
      state.cine.accumMs %= frameDur;
      const next = state.cine.frameIndex + 1;
      if (next >= state.meta.numberOfFrames) {
        if ($("cine-loop").checked) {
          drawCineFrame(0);
        } else {
          stopCinePlayback();
          return;
        }
      } else {
        drawCineFrame(next);
      }
    }
    state.cine.rafId = requestAnimationFrame(tick);
  };
  state.cine.rafId = requestAnimationFrame(tick);
}

function stopCinePlayback() {
  state.cine.playing = false;
  if (state.cine.rafId !== null) {
    cancelAnimationFrame(state.cine.rafId);
    state.cine.rafId = null;
  }
  const btn = $("btn-cine-play");
  if (btn) btn.textContent = "▶ Play";
}

function initCineView() {
  if (!state.instance || !state.meta) return;
  stopCinePlayback();
  state.cine.cache.clear();
  state.cine.cacheOrder = [];
  state.cine.frameIndex = 0;

  const count = state.meta.numberOfFrames;
  const scrubber = $("cine-scrubber");
  scrubber.min = "0";
  scrubber.max = String(Math.max(0, count - 1));
  scrubber.value = "0";

  const detectedFps = state.meta.frameRateFps;
  $("cine-fps").value = detectedFps ? String(Number(detectedFps.toFixed(2))) : "15";
  $("cine-speed").value = "1";
  $("cine-subtitle").textContent = detectedFps
    ? `${count} frames · Detected ${detectedFps.toFixed(2)} fps from ${state.meta.frameRateSource}`
    : `${count} frames · No DICOM frame-rate tag present (defaulting to 15 fps — adjust FPS below)`;

  drawCineFrame(0);
  // Auto-play immediately when a cine file with an explicit time component is opened!
  if (detectedFps) {
    startCinePlayback();
  }
}

// =============================================================================
// Renderer 3: WSI Full-Slide Tiled Multiframe Viewer
// =============================================================================

function applyWsiTransform() {
  const { zoom, panX, panY } = state.wsi;
  const transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  $("wsi-canvas").style.transform = transform;
  $("wsi-grid-canvas").style.transform = transform;
  const effectivePct = Math.round(zoom * state.wsi.scaleToCanvas * 100);
  $("wsi-zoom-readout").textContent = `${effectivePct}%`;
}

function fitWsiToStage() {
  const stage = $("wsi-stage");
  const canvas = $("wsi-canvas");
  if (!canvas.width || !canvas.height) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const pad = 16;
  const scaleX = (rect.width - pad * 2) / canvas.width;
  const scaleY = (rect.height - pad * 2) / canvas.height;
  const zoom = Math.min(scaleX, scaleY);
  state.wsi.zoom = zoom;
  state.wsi.panX = (rect.width - canvas.width * zoom) / 2;
  state.wsi.panY = (rect.height - canvas.height * zoom) / 2;
  applyWsiTransform();
}

function drawWsiGridOverlay() {
  const layout = state.meta?.wsiLayout;
  const gridCanvas = $("wsi-grid-canvas");
  const show = $("wsi-grid").checked;
  gridCanvas.classList.toggle("hidden", !show);
  if (!show || !layout) return;

  const scale = state.wsi.scaleToCanvas;
  const mainCanvas = $("wsi-canvas");
  gridCanvas.width = mainCanvas.width;
  gridCanvas.height = mainCanvas.height;
  const ctx = gridCanvas.getContext("2d");
  ctx.clearRect(0, 0, gridCanvas.width, gridCanvas.height);

  ctx.strokeStyle = "rgba(56, 189, 248, 0.7)";
  ctx.lineWidth = Math.max(1, Math.round(1 / Math.max(0.25, scale)));
  ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
  const fontSize = Math.max(10, Math.min(22, Math.round(layout.tileWidth * scale * 0.14)));
  ctx.font = `600 ${fontSize}px ui-monospace, monospace`;
  ctx.textBaseline = "top";

  for (const tile of layout.tiles) {
    const x = tile.colPx * scale;
    const y = tile.rowPx * scale;
    const w = layout.tileWidth * scale;
    const h = layout.tileHeight * scale;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    const label = `#${tile.frameIndex}`;
    const textW = ctx.measureText(label).width + 8;
    ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
    ctx.fillRect(x + 3, y + 3, textW, fontSize + 4);
    ctx.fillStyle = "#38bdf8";
    ctx.fillText(label, x + 7, y + 5);
  }
}

function renderWsiFullSlide() {
  const layout = state.meta?.wsiLayout;
  if (!state.instance || !layout) return;

  const gen = ++state.wsi.renderGen;
  state.wsi.rendered = false;
  $("btn-wsi-download").disabled = true;

  const maxCanvasDim = 4096;
  const maxNativeDim = Math.max(layout.totalWidth, layout.totalHeight);
  const scale = maxNativeDim > maxCanvasDim ? maxCanvasDim / maxNativeDim : 1;
  state.wsi.scaleToCanvas = scale;

  const canvasW = Math.max(1, Math.round(layout.totalWidth * scale));
  const canvasH = Math.max(1, Math.round(layout.totalHeight * scale));

  const canvas = $("wsi-canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0a0d12";
  ctx.fillRect(0, 0, canvasW, canvasH);

  fitWsiToStage();
  drawWsiGridOverlay();

  const scaleNote = scale < 1 ? ` · display scaled to ${canvasW}×${canvasH}` : "";
  $("wsi-subtitle").textContent =
    `${layout.totalWidth} × ${layout.totalHeight} px · ${layout.tileCols}×${layout.tileRows} grid (${layout.tiles.length} tiles of ${layout.tileWidth}×${layout.tileHeight}) · ${layout.organizationType}${scaleNote}`;

  const progressWrap = $("wsi-progress-wrap");
  const progressFill = $("wsi-progress-fill");
  const progressText = $("wsi-progress-text");
  progressWrap.classList.remove("hidden");
  progressFill.style.width = "0%";

  const tileScratch = document.createElement("canvas");
  const tileCtx = tileScratch.getContext("2d");
  const applyIccProfile = $("wsi-icc").checked;
  const tiles = layout.tiles;
  const tStart = performance.now();
  let idx = 0;

  const stepBatch = () => {
    if (state.wsi.renderGen !== gen || !state.instance) return;
    const batchStart = performance.now();

    try {
      while (idx < tiles.length && performance.now() - batchStart < 14) {
        const tile = tiles[idx];
        const rgba = state.instance.renderFrameRgba({
          frameIndex: tile.frameIndex,
          applyIccProfile,
        });
        if (tileScratch.width !== rgba.width || tileScratch.height !== rgba.height) {
          tileScratch.width = rgba.width;
          tileScratch.height = rgba.height;
        }
        const imgData = new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height);
        tileCtx.putImageData(imgData, 0, 0);

        const dx = tile.colPx * scale;
        const dy = tile.rowPx * scale;
        const dw = rgba.width * scale;
        const dh = rgba.height * scale;
        ctx.drawImage(tileScratch, dx, dy, dw, dh);
        idx += 1;
      }
    } catch (err) {
      progressWrap.classList.add("hidden");
      showError(`WSI tile ${idx} failed to render: ${err?.message || err}`);
      return;
    }

    const pct = tiles.length > 0 ? Math.round((idx / tiles.length) * 100) : 100;
    progressFill.style.width = `${pct}%`;

    if (idx < tiles.length) {
      progressText.textContent = `Rendering tiles: ${idx} / ${tiles.length} (${pct}%)…`;
      requestAnimationFrame(stepBatch);
    } else {
      const totalMs = performance.now() - tStart;
      state.wsi.rendered = true;
      progressWrap.classList.add("hidden");
      progressText.textContent =
        `Rendered all ${tiles.length} tiles in ${totalMs.toFixed(0)} ms (${(totalMs / Math.max(1, tiles.length)).toFixed(1)} ms/tile)`;
      $("btn-wsi-download").disabled = false;
    }
  };

  requestAnimationFrame(stepBatch);
}

// =============================================================================
// Renderer 4: Volumetric 3D MPR (Axial, Sagittal, Coronal)
// =============================================================================

function getMprReformatOpts(view) {
  const opts = {
    depthMm: state.mpr.depthsMm[view] || 0,
    maxDim: MPR_MAX_DIM,
    interpolation: $("mpr-interp").value,
    slabThicknessMm: Math.max(0, Number($("mpr-slab-thickness").value) || 0),
    slabProjection: $("mpr-slab-proj").value,
  };
  const wc = $("mpr-wc").value.trim();
  const ww = $("mpr-ww").value.trim();
  if (wc !== "" && ww !== "") {
    opts.windowCenter = Number(wc);
    opts.windowWidth = Number(ww);
  }
  return opts;
}

function updateActiveMprPresetButtons() {
  const wc = $("mpr-wc").value.trim();
  const ww = $("mpr-ww").value.trim();
  for (const btn of document.querySelectorAll(".mpr-preset-btn")) {
    const match = (btn.dataset.wc || "") === wc && (btn.dataset.ww || "") === ww;
    btn.classList.toggle("active", match);
  }
}

function drawMprCrosshair(view) {
  const overlay = $(`mpr-overlay-${view}`);
  const canvas = $(`mpr-canvas-${view}`);
  const wrap = overlay.parentElement;
  const rect = wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = window.devicePixelRatio || 1;
  overlay.width = Math.round(rect.width * dpr);
  overlay.height = Math.round(rect.height * dpr);
  const ctx = overlay.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  if (!$("mpr-crosshairs").checked || !state.mpr.crosshairWorld) return;
  const info = state.mpr.planes[view];
  if (!info || !canvas.width || !canvas.height) return;

  const canvasRect = canvas.getBoundingClientRect();
  const ox = canvasRect.left - rect.left;
  const oy = canvasRect.top - rect.top;
  const cw = canvasRect.width;
  const ch = canvasRect.height;
  if (!cw || !ch) return;

  const planeOrigin = add3(info.origin, scale3(info.normal, state.mpr.depthsMm[view] || 0));
  const rel = sub3(state.mpr.crosshairWorld, planeOrigin);
  const colPx = dot3(rel, info.rowDir) / info.spacingMm + info.width / 2;
  const rowPx = dot3(rel, info.colDir) / info.spacingMm + info.height / 2;

  const x = ox + (colPx / info.width) * cw;
  const y = oy + (rowPx / info.height) * ch;

  // Color-code vertical & horizontal reference lines by the other two orthogonal planes.
  const lineColors = {
    axial: { v: MPR_COLORS.sagittal, h: MPR_COLORS.coronal },
    sagittal: { v: MPR_COLORS.coronal, h: MPR_COLORS.axial },
    coronal: { v: MPR_COLORS.sagittal, h: MPR_COLORS.axial },
  }[view];

  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);

  if (x >= ox && x <= ox + cw) {
    ctx.strokeStyle = lineColors.v;
    ctx.beginPath();
    ctx.moveTo(x, oy);
    ctx.lineTo(x, oy + ch);
    ctx.stroke();
  }
  if (y >= oy && y <= oy + ch) {
    ctx.strokeStyle = lineColors.h;
    ctx.beginPath();
    ctx.moveTo(ox, y);
    ctx.lineTo(ox + cw, y);
    ctx.stroke();
  }
  ctx.restore();
}

function renderMprPlane(view) {
  if (!state.mpr.volume) return 0;
  const info = state.mpr.planes[view];
  if (!info) return 0;

  const t0 = performance.now();
  const rgba = state.mpr.volume.reformatPlaneRgba(view, getMprReformatOpts(view));
  const ms = performance.now() - t0;

  const canvas = $(`mpr-canvas-${view}`);
  if (canvas.width !== rgba.width || canvas.height !== rgba.height) {
    canvas.width = rgba.width;
    canvas.height = rgba.height;
  }
  const ctx = canvas.getContext("2d");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height), 0, 0);

  const depth = state.mpr.depthsMm[view] || 0;
  const span = Math.max(1e-6, info.maxDepthMm - info.minDepthMm);
  const frac = Math.min(1, Math.max(0, (depth - info.minDepthMm) / span));
  const sliceIdx = Math.round(frac * Math.max(0, info.sliceCount - 1));

  $(`mpr-slider-${view}`).value = String(sliceIdx);
  $(`mpr-readout-${view}`).textContent =
    `${sliceIdx + 1}/${info.sliceCount} · ${depth >= 0 ? "+" : ""}${depth.toFixed(1)} mm (${rgba.width}×${rgba.height})`;

  drawMprCrosshair(view);
  return ms;
}

function renderAllMprPlanes() {
  if (!state.mpr.volume) return;
  let totalMs = 0;
  for (const view of MPR_VIEWS) {
    totalMs += renderMprPlane(view);
  }
  const slab = Number($("mpr-slab-thickness").value) || 0;
  const slabLabel = slab > 0 ? ` · ${slab} mm ${$("mpr-slab-proj").value.toUpperCase()}` : " · thin slice";
  $("mpr-stats").textContent =
    `Reformatted Axial, Sagittal & Coronal in ${totalMs.toFixed(1)} ms${slabLabel}`;
}

function syncCrosshairFromPlaneEvent(view, clientX, clientY) {
  const info = state.mpr.planes[view];
  const canvas = $(`mpr-canvas-${view}`);
  if (!info || !canvas) return;

  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const uNorm = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const vNorm = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));

  const colPx = uNorm * info.width;
  const rowPx = vNorm * info.height;
  const planeOrigin = add3(info.origin, scale3(info.normal, state.mpr.depthsMm[view] || 0));
  const world = add3(
    planeOrigin,
    add3(
      scale3(info.rowDir, (colPx - info.width / 2) * info.spacingMm),
      scale3(info.colDir, (rowPx - info.height / 2) * info.spacingMm),
    ),
  );
  state.mpr.crosshairWorld = world;

  for (const otherView of MPR_VIEWS) {
    if (otherView === view) {
      drawMprCrosshair(view);
      continue;
    }
    const oInfo = state.mpr.planes[otherView];
    const d = dot3(sub3(world, oInfo.origin), oInfo.normal);
    state.mpr.depthsMm[otherView] = Math.min(oInfo.maxDepthMm, Math.max(oInfo.minDepthMm, d));
    renderMprPlane(otherView);
  }
}

function finishMprSetup(buildMs = null) {
  const info = state.mpr.info;
  if (!state.mpr.volume || !info) return;

  const tiltNote = info.desheared ? ` · desheared (${info.gantryTiltDeg.toFixed(1)}° tilt)` : "";
  $("mpr-subtitle").textContent =
    `${info.cols}×${info.rows}×${info.numSlices} voxels · ${info.colSpacingMm.toFixed(2)}×${info.rowSpacingMm.toFixed(2)}×${info.sliceSpacingMm.toFixed(2)} mm${tiltNote}`;

  state.mpr.crosshairWorld = [...info.center];
  for (const view of MPR_VIEWS) {
    const pInfo = state.mpr.volume.planeInfo(view, MPR_MAX_DIM);
    state.mpr.planes[view] = pInfo;
    state.mpr.depthsMm[view] = 0;
    const slider = $(`mpr-slider-${view}`);
    slider.min = "0";
    slider.max = String(Math.max(0, pInfo.sliceCount - 1));
    slider.value = String(Math.floor((pInfo.sliceCount - 1) / 2));
  }

  updateRendererModeButtons();
  updateActiveMprPresetButtons();
  renderAllMprPlanes();
  if (buildMs !== null) {
    $("mpr-stats").textContent =
      `Built ${info.cols}×${info.rows}×${info.numSlices} volume in ${buildMs.toFixed(0)} ms · ${$("mpr-stats").textContent}`;
  }
}

function ensureAndRenderMpr() {
  if (state.mpr.volume) {
    finishMprSetup();
    return;
  }
  if (!state.instance || !state.meta?.canBuildVolume) return;

  const gen = ++state.mpr.buildGen;
  const dimsHint =
    state.meta.columns && state.meta.rows && state.meta.numberOfFrames
      ? `${state.meta.columns}×${state.meta.rows}×${state.meta.numberOfFrames}`
      : "3D";
  $("mpr-subtitle").textContent = `Decoding & assembling ${dimsHint} volume in WebAssembly…`;
  $("mpr-stats").textContent = "Building 3D volume…";

  // Yield one animation frame so loading text paints before synchronous WASM volume decode.
  requestAnimationFrame(() => {
    if (state.mpr.buildGen !== gen || !state.instance) return;
    try {
      const t0 = performance.now();
      state.mpr.volume = state.instance.buildVolume();
      const buildMs = performance.now() - t0;
      state.mpr.info = state.mpr.volume.info();
      finishMprSetup(buildMs);
    } catch (err) {
      showError(`Failed to build 3D MPR volume: ${err?.message || err}`);
    }
  });
}

// =============================================================================
// JSON / Edit / Transcode Tabs
// =============================================================================

function runJsonInspect() {
  if (!state.bytes || !state.wasm) return;
  showError(null);

  const mode = $("json-mode").value;
  try {
    const t0 = performance.now();
    let jsonStr;
    if (mode === "filter") {
      const tags = $("json-filter-tags")
        .value.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      jsonStr = state.wasm.readTags(state.bytes, tags);
      state.lastJsonFormat = "flat";
    } else {
      const format = $("json-format").value;
      const keyStyle = $("json-keys").value;
      const bulkData = $("json-bulk").value;
      jsonStr = state.wasm.readJson(state.bytes, { format, keyStyle, bulkData });
      state.lastJsonFormat = format;
    }
    const ms = performance.now() - t0;
    const pretty = JSON.stringify(JSON.parse(jsonStr), null, 2);
    state.lastJson = jsonStr;

    const maxDisplayChars = 250_000;
    $("json-output").textContent =
      pretty.length > maxDisplayChars
        ? `${pretty.slice(0, maxDisplayChars)}\n\n… (truncated display at ${maxDisplayChars.toLocaleString()} chars; Copy JSON copies the full output)`
        : pretty;

    $("json-stats").textContent = `${formatBytes(jsonStr.length)} JSON generated in ${ms.toFixed(1)} ms`;
    $("btn-json-copy").disabled = false;
    $("btn-json-to-dicom").disabled = mode === "filter";
  } catch (err) {
    showError(`JSON read failed: ${err?.message || err}`);
  }
}

function runEditTags() {
  if (!state.bytes || !state.wasm) return;
  showError(null);

  const set = {};
  for (const rawLine of $("edit-set").value.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq === -1) {
      showError(`Invalid set entry '${line}': expected KEY=VALUE`);
      return;
    }
    set[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }

  const remove = $("edit-remove")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const removePrivateTags = $("edit-remove-private").checked;

  try {
    const t0 = performance.now();
    const edited = state.wasm.editTags(state.bytes, { set, remove, removePrivateTags });
    const ms = performance.now() - t0;

    state.lastEditedBytes = edited;
    $("btn-edit-load").disabled = false;
    $("btn-edit-download").disabled = false;

    const checkKeys = Object.keys(set);
    const verifyJson =
      checkKeys.length > 0
        ? JSON.stringify(JSON.parse(state.wasm.readTags(edited, checkKeys)), null, 2)
        : JSON.stringify(JSON.parse(state.wasm.readJson(edited)), null, 2);

    $("edit-stats").textContent =
      `Edited DICOM in ${ms.toFixed(1)} ms (${formatBytes(state.bytes.length)} → ${formatBytes(edited.length)}). Verified tags:`;
    const out = $("edit-output");
    out.textContent = verifyJson;
    out.classList.remove("hidden");
  } catch (err) {
    showError(`Edit failed: ${err?.message || err}`);
  }
}

function runTranscode() {
  if (!state.bytes || !state.wasm) return;
  showError(null);

  const targetUid = $("transcode-target").value;
  try {
    const t0 = performance.now();
    const out = state.wasm.transcode(state.bytes, targetUid);
    const ms = performance.now() - t0;

    state.lastTranscodedBytes = out;
    state.lastTranscodeUid = targetUid;
    $("btn-transcode-download").disabled = false;

    const el = $("transcode-result");
    el.textContent = `Transcoded to ${targetUid} in ${ms.toFixed(1)} ms: ${formatBytes(state.bytes.length)} → ${formatBytes(out.length)} (valid DICOM: ${state.wasm.checkDicom(out)})`;
    el.classList.remove("hidden");
  } catch (err) {
    showError(`Transcode failed: ${err?.message || err}`);
  }
}

// =============================================================================
// Event Wiring
// =============================================================================

function bindEvents() {
  const dropzone = $("dropzone");
  const fileInput = $("file-input");

  const setActiveSampleButton = (sampleName) => {
    for (const b of document.querySelectorAll(".sample-btn")) {
      b.classList.toggle("active", Boolean(sampleName && b.dataset.sample === sampleName));
    }
  };

  const handleFileList = async (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    setActiveSampleButton(null);
    if (files.length === 1) {
      const bytes = new Uint8Array(await files[0].arrayBuffer());
      setFileLoaded(files[0].name, bytes);
    } else {
      await setMultiFilesLoaded(files);
    }
  };

  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", (e) => {
    handleFileList(e.target.files);
    fileInput.value = "";
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFileList(e.dataTransfer?.files);
  });

  for (const btn of document.querySelectorAll(".sample-btn")) {
    btn.addEventListener("click", async () => {
      const sample = btn.dataset.sample;
      showError(null);
      setActiveSampleButton(sample);
      const origLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Loading…";
      try {
        const bytes = await fetchSample(sample);
        setFileLoaded(sample, bytes);
      } catch (err) {
        setActiveSampleButton(null);
        showError(err?.message || String(err));
      } finally {
        btn.disabled = false;
        btn.textContent = origLabel;
      }
    });
  }

  // Renderer mode switcher
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      setActiveRendererMode(btn.dataset.mode);
    });
  }

  // Single Frame events
  $("btn-render").addEventListener("click", runRender);
  $("btn-render-reset").addEventListener("click", () => {
    $("render-format").value = "png";
    $("render-quality").value = "90";
    $("render-max-size").value = "";
    $("render-frame-index").value = "0";
    $("render-wc").value = "";
    $("render-ww").value = "";
    $("render-modality-lut").checked = true;
    $("render-voi-lut").checked = true;
    $("render-icc").checked = true;
    $("render-pad").checked = false;
    if (state.instance) runRender();
  });
  $("btn-render-download").addEventListener("click", () => {
    if (!state.lastRenderFrame) return;
    const ext = state.lastRenderFrame.mimeType === "image/png" ? "png" : "jpg";
    const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
    downloadBytes(state.lastRenderFrame.data, `${base}.${ext}`, state.lastRenderFrame.mimeType);
  });

  // Cine Player events
  $("btn-cine-play").addEventListener("click", () => {
    if (state.cine.playing) {
      stopCinePlayback();
    } else {
      startCinePlayback();
    }
  });
  $("btn-cine-prev").addEventListener("click", () => {
    stopCinePlayback();
    drawCineFrame(state.cine.frameIndex - 1);
  });
  $("btn-cine-next").addEventListener("click", () => {
    stopCinePlayback();
    drawCineFrame(state.cine.frameIndex + 1);
  });
  $("cine-scrubber").addEventListener("input", (e) => {
    stopCinePlayback();
    drawCineFrame(Number(e.target.value) || 0);
  });
  $("btn-cine-apply").addEventListener("click", () => {
    state.cine.cache.clear();
    state.cine.cacheOrder = [];
    drawCineFrame(state.cine.frameIndex);
  });
  $("btn-cine-download").addEventListener("click", () => {
    if (!state.instance) return;
    try {
      const opts = { ...getCineRenderOpts(state.cine.frameIndex), format: "png" };
      const frame = state.instance.renderFrame(opts);
      const base = (state.fileName || "cine").replace(/\.dcm$/i, "");
      downloadBytes(frame.data, `${base}_frame_${state.cine.frameIndex + 1}.png`, frame.mimeType);
    } catch (err) {
      showError(`Frame download failed: ${err?.message || err}`);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (state.activeMode !== "cine" || !state.meta || state.meta.numberOfFrames < 2) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.code === "Space") {
      e.preventDefault();
      state.cine.playing ? stopCinePlayback() : startCinePlayback();
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      stopCinePlayback();
      drawCineFrame(state.cine.frameIndex - 1);
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      stopCinePlayback();
      drawCineFrame(state.cine.frameIndex + 1);
    }
  });

  // WSI Viewer events
  const wsiStage = $("wsi-stage");
  const zoomWsiBy = (factor, anchorX, anchorY) => {
    const rect = wsiStage.getBoundingClientRect();
    const cx = anchorX ?? rect.width / 2;
    const cy = anchorY ?? rect.height / 2;
    const prevZoom = state.wsi.zoom;
    const nextZoom = Math.min(16, Math.max(0.05, prevZoom * factor));
    const ratio = nextZoom / prevZoom;
    state.wsi.panX = cx - (cx - state.wsi.panX) * ratio;
    state.wsi.panY = cy - (cy - state.wsi.panY) * ratio;
    state.wsi.zoom = nextZoom;
    applyWsiTransform();
  };

  $("btn-wsi-zoom-in").addEventListener("click", () => zoomWsiBy(1.35));
  $("btn-wsi-zoom-out").addEventListener("click", () => zoomWsiBy(1 / 1.35));
  $("btn-wsi-fit").addEventListener("click", fitWsiToStage);
  $("btn-wsi-100").addEventListener("click", () => {
    const rect = wsiStage.getBoundingClientRect();
    const canvas = $("wsi-canvas");
    state.wsi.zoom = 1 / Math.max(1e-4, state.wsi.scaleToCanvas);
    state.wsi.panX = (rect.width - canvas.width * state.wsi.zoom) / 2;
    state.wsi.panY = (rect.height - canvas.height * state.wsi.zoom) / 2;
    applyWsiTransform();
  });
  $("wsi-grid").addEventListener("change", drawWsiGridOverlay);
  $("wsi-icc").addEventListener("change", () => {
    if (state.activeMode === "wsi") renderWsiFullSlide();
  });
  $("btn-wsi-download").addEventListener("click", () => {
    const canvas = $("wsi-canvas");
    canvas.toBlob((blob) => {
      if (!blob) return;
      const base = (state.fileName || "wsi").replace(/\.dcm$/i, "");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${base}_full_slide.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, "image/png");
  });

  wsiStage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const rect = wsiStage.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      zoomWsiBy(factor, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false },
  );
  wsiStage.addEventListener("pointerdown", (e) => {
    state.wsi.dragging = true;
    state.wsi.dragStartX = e.clientX;
    state.wsi.dragStartY = e.clientY;
    state.wsi.panStartX = state.wsi.panX;
    state.wsi.panStartY = state.wsi.panY;
    wsiStage.classList.add("dragging");
    wsiStage.setPointerCapture(e.pointerId);
  });
  wsiStage.addEventListener("pointermove", (e) => {
    if (!state.wsi.dragging) return;
    state.wsi.panX = state.wsi.panStartX + (e.clientX - state.wsi.dragStartX);
    state.wsi.panY = state.wsi.panStartY + (e.clientY - state.wsi.dragStartY);
    applyWsiTransform();
  });
  const endWsiDrag = () => {
    state.wsi.dragging = false;
    wsiStage.classList.remove("dragging");
  };
  wsiStage.addEventListener("pointerup", endWsiDrag);
  wsiStage.addEventListener("pointercancel", endWsiDrag);

  // Volumetric MPR events
  $("btn-mpr-apply").addEventListener("click", () => {
    updateActiveMprPresetButtons();
    renderAllMprPlanes();
  });
  for (const btn of document.querySelectorAll(".mpr-preset-btn")) {
    btn.addEventListener("click", () => {
      $("mpr-wc").value = btn.dataset.wc || "";
      $("mpr-ww").value = btn.dataset.ww || "";
      updateActiveMprPresetButtons();
      renderAllMprPlanes();
    });
  }
  $("mpr-crosshairs").addEventListener("change", () => {
    for (const view of MPR_VIEWS) drawMprCrosshair(view);
  });
  $("btn-mpr-reset").addEventListener("click", () => {
    $("mpr-wc").value = "";
    $("mpr-ww").value = "";
    $("mpr-slab-thickness").value = "0";
    $("mpr-slab-proj").value = "mip";
    $("mpr-interp").value = "trilinear";
    updateActiveMprPresetButtons();
    if (state.mpr.info) {
      state.mpr.crosshairWorld = [...state.mpr.info.center];
    }
    for (const view of MPR_VIEWS) {
      state.mpr.depthsMm[view] = 0;
    }
    renderAllMprPlanes();
  });

  for (const view of MPR_VIEWS) {
    const slider = $(`mpr-slider-${view}`);
    slider.addEventListener("input", () => {
      const pInfo = state.mpr.planes[view];
      if (!pInfo) return;
      const idx = Number(slider.value) || 0;
      const frac = pInfo.sliceCount > 1 ? idx / (pInfo.sliceCount - 1) : 0.5;
      const depth = pInfo.minDepthMm + frac * (pInfo.maxDepthMm - pInfo.minDepthMm);
      state.mpr.depthsMm[view] = depth;
      if (state.mpr.crosshairWorld) {
        const prevD = dot3(sub3(state.mpr.crosshairWorld, pInfo.origin), pInfo.normal);
        state.mpr.crosshairWorld = add3(
          state.mpr.crosshairWorld,
          scale3(pInfo.normal, depth - prevD),
        );
      }
      renderMprPlane(view);
      for (const other of MPR_VIEWS) {
        if (other !== view) drawMprCrosshair(other);
      }
    });

    const wrap = $(`mpr-canvas-${view}`).parentElement;
    wrap.addEventListener(
      "wheel",
      (e) => {
        if (!state.mpr.volume) return;
        e.preventDefault();
        const pInfo = state.mpr.planes[view];
        if (!pInfo) return;
        const delta = e.deltaY > 0 ? pInfo.stepMm : -pInfo.stepMm;
        const nextDepth = Math.min(
          pInfo.maxDepthMm,
          Math.max(pInfo.minDepthMm, (state.mpr.depthsMm[view] || 0) + delta),
        );
        state.mpr.depthsMm[view] = nextDepth;
        if (state.mpr.crosshairWorld) {
          const prevD = dot3(sub3(state.mpr.crosshairWorld, pInfo.origin), pInfo.normal);
          state.mpr.crosshairWorld = add3(
            state.mpr.crosshairWorld,
            scale3(pInfo.normal, nextDepth - prevD),
          );
        }
        renderMprPlane(view);
        for (const other of MPR_VIEWS) {
          if (other !== view) drawMprCrosshair(other);
        }
      },
      { passive: false },
    );

    wrap.addEventListener("pointerdown", (e) => {
      if (!state.mpr.volume) return;
      state.mpr.draggingView = view;
      wrap.setPointerCapture(e.pointerId);
      syncCrosshairFromPlaneEvent(view, e.clientX, e.clientY);
    });
    wrap.addEventListener("pointermove", (e) => {
      if (state.mpr.draggingView !== view) return;
      syncCrosshairFromPlaneEvent(view, e.clientX, e.clientY);
    });
    const endMprDrag = () => {
      if (state.mpr.draggingView === view) state.mpr.draggingView = null;
    };
    wrap.addEventListener("pointerup", endMprDrag);
    wrap.addEventListener("pointercancel", endMprDrag);
  }

  for (const btn of document.querySelectorAll(".mpr-dl-btn")) {
    btn.addEventListener("click", () => {
      const view = btn.dataset.view;
      if (!state.mpr.volume) return;
      try {
        const rendered = state.mpr.volume.reformatPlane(view, {
          ...getMprReformatOpts(view),
          format: "png",
        });
        const base = (state.fileName || "mpr").replace(/\.dcm$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
        downloadBytes(rendered.data, `${base}_${view}.png`, rendered.mimeType);
      } catch (err) {
        showError(`Failed to export ${view} PNG: ${err?.message || err}`);
      }
    });
  }

  window.addEventListener("resize", () => {
    if (state.activeMode === "mpr" && state.mpr.volume) {
      for (const view of MPR_VIEWS) drawMprCrosshair(view);
    }
  });

  // JSON / Edit / Transcode / Codecs events
  $("json-mode").addEventListener("change", () => {
    const isFilter = $("json-mode").value === "filter";
    $("json-format-wrap").classList.toggle("hidden", isFilter);
    $("json-keys-wrap").classList.toggle("hidden", isFilter);
    $("json-bulk-wrap").classList.toggle("hidden", isFilter);
    $("json-filter-wrap").classList.toggle("hidden", !isFilter);
  });
  $("btn-json-run").addEventListener("click", runJsonInspect);
  $("btn-json-copy").addEventListener("click", async () => {
    if (!state.lastJson) return;
    await navigator.clipboard.writeText(state.lastJson);
    const btn = $("btn-json-copy");
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => (btn.textContent = prev), 1200);
  });
  $("btn-json-to-dicom").addEventListener("click", () => {
    if (!state.lastJson || !state.bytes) return;
    try {
      const out = state.wasm.writeJson(state.lastJson, {
        format: state.lastJsonFormat,
        bulkDataSource: state.bytes,
      });
      const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
      downloadBytes(out, `${base}.roundtrip.dcm`);
    } catch (err) {
      showError(`writeJson failed: ${err?.message || err}`);
    }
  });

  $("btn-edit-apply").addEventListener("click", runEditTags);
  $("btn-edit-load").addEventListener("click", () => {
    if (!state.lastEditedBytes) return;
    const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
    setFileLoaded(`${base}.edited.dcm`, state.lastEditedBytes);
  });
  $("btn-edit-download").addEventListener("click", () => {
    if (!state.lastEditedBytes) return;
    const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
    downloadBytes(state.lastEditedBytes, `${base}.edited.dcm`);
  });

  $("btn-transcode").addEventListener("click", runTranscode);
  $("btn-transcode-download").addEventListener("click", () => {
    if (!state.lastTranscodedBytes) return;
    const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
    downloadBytes(state.lastTranscodedBytes, `${base}.${state.lastTranscodeUid}.dcm`);
  });

  $("codec-search").addEventListener("input", renderCodecTable);
  $("codec-pixel-only").addEventListener("change", renderCodecTable);
}

async function main() {
  initTabs();
  bindEvents();

  const statusEl = $("wasm-status");
  try {
    const t0 = performance.now();
    state.wasm = await loadWasmModule();
    const initMs = performance.now() - t0;

    state.syntaxes = state.wasm.listTransferSyntaxes();
    const decodeCount = state.syntaxes.filter((s) => s.canDecodePixelData).length;
    const encodeCount = state.syntaxes.filter((s) => s.canEncodePixelData).length;

    statusEl.textContent = `WASM v${state.wasm.version()} Ready (${initMs.toFixed(0)} ms)`;
    statusEl.className = "pill pill-ready";
    $("codec-summary").textContent = `${state.syntaxes.length} Syntaxes · ${decodeCount} Dec / ${encodeCount} Enc`;

    renderCodecTable();
    populateTranscodeSelect();
  } catch (err) {
    statusEl.textContent = "WASM Load Error";
    statusEl.className = "pill pill-error";
    showError(err?.message || String(err));
  }
}

main();
