// Pure static ES module demo for dcmnorm-wasm (zero build step).
// Works both locally (bindings/wasm/demo/ -> ../pkg/) and on GitHub Pages (./pkg/).

const state = {
  wasm: null,
  syntaxes: [],
  fileName: null,
  bytes: null,
  lastJson: null,
  lastJsonFormat: "flat",
  lastRenderUrl: null,
  lastRenderFrame: null,
  lastEditedBytes: null,
  lastTranscodedBytes: null,
  lastTranscodeUid: null,
};

const $ = (id) => document.getElementById(id);

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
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

function setFileLoaded(name, bytes) {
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
    $("render-preview").classList.add("hidden");
    $("render-placeholder").classList.remove("hidden");
    $("render-placeholder").textContent = "File is not a recognized DICOM object.";
    $("json-output").textContent = "File is not a recognized DICOM object.";
    return;
  }

  try {
    const parsed = JSON.parse(state.wasm.readJson(bytes));
    const tsUid = parsed.TransferSyntaxUID || "Unknown";
    const tsInfo = state.syntaxes.find((s) => s.uid === tsUid);
    const rows = parsed.Rows;
    const cols = parsed.Columns;
    const frames = Number(parsed.NumberOfFrames) || (rows && cols ? 1 : 0);

    $("meta-modality").textContent = parsed.Modality || "—";
    $("meta-dims").textContent = rows && cols ? `${cols} × ${rows}` : "No pixel data";
    $("meta-frames").textContent = frames > 0 ? String(frames) : "0";
    $("meta-ts").textContent = tsInfo ? `${tsInfo.name} (${tsUid})` : tsUid;

    const frameInput = $("render-frame-index");
    frameInput.value = "0";
    frameInput.max = String(Math.max(0, frames - 1));
    $("frame-count-hint").textContent = frames > 1 ? `(0–${frames - 1})` : "(0)";

    // Run JSON view immediately and render frame 0 if pixel data is present.
    runJsonInspect();
    if (rows && cols) {
      runRender();
    } else {
      $("render-preview").classList.add("hidden");
      $("render-placeholder").classList.remove("hidden");
      $("render-placeholder").textContent = "This DICOM instance has no image pixel data (e.g. Structured Report / PDF).";
      $("render-stats").textContent = "";
      $("btn-render-download").disabled = true;
    }
  } catch (err) {
    showError(`Failed to inspect DICOM metadata: ${err?.message || err}`);
  }
}

function runRender() {
  if (!state.bytes || !state.wasm) return;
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
    const frame = state.wasm.renderFrame(state.bytes, opts);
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
      `Rendered ${frame.width}×${frame.height} (${frame.mimeType}, ${formatBytes(frame.data.length)}) in ${ms.toFixed(1)} ms`;
  } catch (err) {
    $("render-preview").classList.add("hidden");
    $("render-placeholder").classList.remove("hidden");
    $("render-placeholder").textContent = `Render error: ${err?.message || err}`;
    $("render-stats").textContent = "";
    $("btn-render-download").disabled = true;
  }
}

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

function bindEvents() {
  const dropzone = $("dropzone");
  const fileInput = $("file-input");

  const handleFile = async (file) => {
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    setFileLoaded(file.name, bytes);
  };

  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", (e) => handleFile(e.target.files?.[0]));
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer?.files?.[0]);
  });

  for (const btn of document.querySelectorAll(".sample-btn")) {
    btn.addEventListener("click", async () => {
      const sample = btn.dataset.sample;
      showError(null);
      try {
        const bytes = await fetchSample(sample);
        setFileLoaded(sample, bytes);
      } catch (err) {
        showError(err?.message || String(err));
      }
    });
  }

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
    if (state.bytes) runRender();
  });
  $("btn-render-download").addEventListener("click", () => {
    if (!state.lastRenderFrame) return;
    const ext = state.lastRenderFrame.mimeType === "image/png" ? "png" : "jpg";
    const base = (state.fileName || "dicom").replace(/\.dcm$/i, "");
    downloadBytes(state.lastRenderFrame.data, `${base}.${ext}`, state.lastRenderFrame.mimeType);
  });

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
