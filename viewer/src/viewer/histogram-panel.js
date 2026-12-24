/**
 * histogram-panel.js - toolbar-triggered pixel-value histogram (bar chart + stats) for the
 * currently selected instance, one frame at a time. Fetched via the source's
 * studies.histogram action, which counts over the same modality-LUT-applied
 * grayscale values pixel-probe.js already reads for the hover readout - so e.g. a CT frame's
 * bins are in Hounsfield units, matching what the probe already shows for the same frame.
 *
 * A frame is either one grayscale histogram, or three - one each for red/green/blue - for an
 * RGB/color frame (see dcmnorm's FrameHistogram.channel doc). Every function here works off
 * `hgpLastChannels`, an array of 1 or 3 of these, always sharing the same bin count/range (the
 * server fixes RGB channels to a shared 0-255 range for exactly this reason - see
 * rgb_channel_histograms's own doc in dcmnorm) so one set of bar x-positions applies to all of
 * them.
 *
 * Plain globals prefixed hgp*, following pixel-probe.js's own convention - safe to reference
 * here since every script of the viewer has already run by the time any of
 * this runs. `hgpShowHistogram(controller)` is the sole entry point, called directly from
 * viewport-grid.js's `_wireGlobalToolbar()` (mirrors how that file dispatches to
 * `c.showSelectedInstanceMetadata()` for the neighboring "Metadata" button).
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

// The most recently fetched frame's channel histograms (length 1 grayscale, or 3 red/green/blue),
// kept around so toggling log/linear scale (and redrawing the hover highlight) redraws instantly
// without a round trip.
let hgpLastChannels = null;
// Which bin the cursor is currently over, or null - drawn as a highlight band and read by the
// tooltip. Reset on mouseleave and whenever a new histogram is loaded.
let hgpHoveredBinIndex = null;
// Whose histogram the dialog shows: {controller, image, frameIndex}, or null. Each load has a number: only the last one counts.
let hgpShown = null;
let hgpLoads = 0;

const HGP_CHANNEL_COLORS = {
  red: "rgba(230, 74, 74, 0.55)",
  green: "rgba(66, 189, 106, 0.55)",
  blue: "rgba(74, 138, 230, 0.55)",
};
const HGP_GRAYSCALE_COLOR = "#3a7cc4";

function hgpDrawHistogram(canvas, channels, useLogScale, hoveredBinIndex) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (!channels || !channels.length) return;

  const binCount = channels[0].counts.length;
  if (!binCount) return;
  const maxCount = channels.reduce(
    (max, channel) => channel.counts.reduce((innerMax, count) => Math.max(innerMax, count), max),
    0,
  );
  if (maxCount <= 0) return;

  // Histograms are typically dominated by one or two huge bins (background/air) that would
  // flatten every other bin to invisibility on a linear axis - log scale (the default) trades
  // exact proportions for a readable shape across the whole range.
  const scaledHeight = (count) => {
    if (count <= 0) return 0;
    const fraction = useLogScale
      ? Math.log10(count + 1) / Math.log10(maxCount + 1)
      : count / maxCount;
    return Math.round(fraction * (height - 2));
  };

  const barWidth = width / binCount;
  for (const channel of channels) {
    ctx.fillStyle = channel.channel ? HGP_CHANNEL_COLORS[channel.channel] : HGP_GRAYSCALE_COLOR;
    for (let i = 0; i < binCount; i++) {
      const barHeight = scaledHeight(channel.counts[i]);
      if (barHeight <= 0) continue;
      ctx.fillRect(i * barWidth, height - barHeight, Math.max(1, barWidth - 0.5), barHeight);
    }
  }

  if (hoveredBinIndex != null) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
    ctx.fillRect(hoveredBinIndex * barWidth, 0, Math.max(1, barWidth), height);
  }
}

function hgpFormatStats(channels) {
  const round = (value) => Math.round(value * 100) / 100;
  const pixelCount = channels[0].pixelCount;
  const binCount = channels[0].binCount;

  const channelSummaries = channels.map((channel) => {
    const label = channel.channel ? channel.channel[0].toUpperCase() : null;
    const prefix = label ? `${label} ` : "";
    const stats = { min: round(channel.minValue), max: round(channel.maxValue), mean: round(channel.mean), std: round(channel.stdDev) };
    return `${prefix}${t("min {min} max {max} mean {mean} std {std}", stats)}`;
  });

  return [...channelSummaries, `${pixelCount.toLocaleString()} px`, t("{count} bins", { count: binCount })].join("  ·  ");
}

async function hgpFetchFrameChannels(controller, frameIndex, binCount) {
  const selected = controller.getSelectedImageInstance();
  if (!selected) throw new Error(t("No image selected"));
  const response = await controller.source.wsRequest("studies.histogram", {
    studyInstanceUID: selected.studyInstanceUID,
    sopInstanceUID: selected.sopInstanceUID,
    frameIndex,
    binCount,
  });
  const channels = response && response.histograms;
  if (!channels || !channels.length) throw new Error(t("No histogram returned"));
  return channels;
}

function hgpRedraw(useLogScale) {
  if (!hgpLastChannels) return;
  hgpDrawHistogram(DV.byId("histogram-canvas"), hgpLastChannels, useLogScale, hgpHoveredBinIndex);
  $("#histogram-stats").text(hgpFormatStats(hgpLastChannels));
}

function hgpClear(text) {
  hgpLastChannels = null;
  hgpHoveredBinIndex = null;
  $("#histogram-tooltip").hide();
  $("#histogram-stats").text(text);
  const canvas = DV.byId("histogram-canvas");
  if (canvas) canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
}

async function hgpLoadAndRender(controller, frameIndex) {
  const load = (hgpLoads += 1);
  hgpShown = { controller, image: controller.getSelectedImageInstance(), frameIndex };
  const binCount = Number($("#histogram-bin-select").val()) || 256;
  hgpHoveredBinIndex = null;
  $("#histogram-tooltip").hide();
  $("#histogram-stats").text(t("Loading…"));
  try {
    const channels = await hgpFetchFrameChannels(controller, frameIndex, binCount);
    if (controller.destroyed || load !== hgpLoads) return;
    hgpLastChannels = channels;
    hgpRedraw($("#histogram-log-toggle").is(":checked"));
  } catch (error) {
    if (controller.destroyed || load !== hgpLoads) return;
    hgpClear(t("Failed to load histogram: {error}", { error: (error && error.message) || error }));
  }
}

// Maps a mouse event's position to a bin index in `hgpLastChannels`, accounting for the canvas's
// intrinsic pixel size (its width/height attributes, what drawing coordinates use) differing from
// its displayed CSS size (width: 100% of the modal). Returns null outside the canvas's own
// horizontal extent (shouldn't happen for a mousemove ON the canvas, but a safe fallback beats a
// bogus negative/overflowing index).
function hgpBinIndexAtEvent(canvas, binCount, event) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || !binCount) return null;
  const xCanvas = (event.clientX - rect.left) * (canvas.width / rect.width);
  const barWidth = canvas.width / binCount;
  const index = Math.floor(xCanvas / barWidth);
  return index >= 0 && index < binCount ? index : null;
}

function hgpFormatBinTooltip(channels, binIndex) {
  const round = (value) => Math.round(value * 100) / 100;
  const first = channels[0];
  const binStart = first.rangeMin + binIndex * first.binWidth;
  const binEnd = binStart + first.binWidth;
  const range = `${round(binStart)} – ${round(binEnd)}`;

  if (channels.length === 1 && !channels[0].channel) {
    return `${range}  ·  ${channels[0].counts[binIndex].toLocaleString()} px`;
  }

  const perChannel = channels
    .map((channel) => `${channel.channel[0].toUpperCase()} ${channel.counts[binIndex].toLocaleString()}`)
    .join("  ");
  return `${range}  ·  ${perChannel}`;
}

function hgpHandleCanvasHover(event) {
  const canvas = event.currentTarget;
  const $tooltip = $("#histogram-tooltip");
  if (!hgpLastChannels) {
    $tooltip.hide();
    return;
  }

  const binIndex = hgpBinIndexAtEvent(canvas, hgpLastChannels[0].counts.length, event);
  if (binIndex === hgpHoveredBinIndex) {
    // Same bin as last move (common - bins are usually several CSS pixels wide) - just reposition
    // the tooltip, skip the redraw.
    if (binIndex != null) hgpPositionTooltip($tooltip, canvas, event);
    return;
  }

  hgpHoveredBinIndex = binIndex;
  hgpRedraw($("#histogram-log-toggle").is(":checked"));

  if (binIndex == null) {
    $tooltip.hide();
    return;
  }

  $tooltip.text(hgpFormatBinTooltip(hgpLastChannels, binIndex));
  hgpPositionTooltip($tooltip, canvas, event);
  $tooltip.show();
}

function hgpPositionTooltip($tooltip, canvas, event) {
  const wrapRect = DV.ownRect(canvas.parentElement);
  const at = DV.ownPoint(event);
  $tooltip.css({
    left: `${at.x - wrapRect.left}px`,
    top: `${at.y - wrapRect.top}px`,
  });
}

function hgpHandleCanvasLeave() {
  hgpHoveredBinIndex = null;
  $("#histogram-tooltip").hide();
  hgpRedraw($("#histogram-log-toggle").is(":checked"));
}

// Top-level entry point, dispatched from #btn-tool-histogram (see viewport-grid.js).
function hgpShowHistogram(controller) {
  const selected = controller.getSelectedImageInstance();
  if (!selected) return;

  const numberOfFrames = Math.max(1, controller.getSelectedImageFrameCount());
  const initialFrame = Math.min(Math.max(0, controller.selectedFrameIndex || 0), numberOfFrames - 1);

  const $frameInput = $("#histogram-frame-input");
  $frameInput.attr({ min: 0, max: numberOfFrames - 1 }).val(initialFrame);
  $("#histogram-frame-total").text(`/ ${numberOfFrames}`);
  $("#histogram-frame-row").toggle(numberOfFrames > 1);

  const currentFrame = () => {
    const value = Math.round(Number($frameInput.val()));
    return Number.isFinite(value) ? Math.max(0, Math.min(numberOfFrames - 1, value)) : 0;
  };

  $("#histogram-modal").modal("show");
  hgpLoadAndRender(controller, initialFrame);

  $frameInput.off("change").on("change", () => {
    const frameIndex = currentFrame();
    $frameInput.val(frameIndex);
    hgpLoadAndRender(controller, frameIndex);
  });
  $("#histogram-bin-select").off("change").on("change", () => hgpLoadAndRender(controller, currentFrame()));
  $("#histogram-log-toggle").off("change").on("change", () => hgpRedraw($("#histogram-log-toggle").is(":checked")));

  $("#histogram-canvas")
    .off("mousemove.histogram mouseleave.histogram")
    .on("mousemove.histogram", hgpHandleCanvasHover)
    .on("mouseleave.histogram", hgpHandleCanvasLeave);
}

// The viewer closes: the histogram last shown was its study's.
function closeHistogram() {
  hgpLoads += 1;
  hgpLastChannels = null;
  hgpHoveredBinIndex = null;
  hgpShown = null;
}

if (DV.studyViews) {
  DV.studyViews.register({
    name: "the histogram",
    shows: ["#histogram-modal"],
    replaced: ({ sops }) => {
      if (!hgpShown || !hgpShown.image || !sops.has(hgpShown.image.sopInstanceUID)) return;
      hgpLoads += 1;
      hgpClear(t("The image was replaced or withdrawn"));
      hgpShown.gone = true;
    },
    reread: ({ sops, source, studyUid }) => {
      if (!hgpShown || !hgpShown.gone || !sops.has(hgpShown.image.sopInstanceUID)) return;
      const { controller, image, frameIndex } = hgpShown;
      const now = controller.destroyed ? null : controller.getSelectedImageInstance();
      if (!now || now.sopInstanceUID !== image.sopInstanceUID || !source.arrived(studyUid, image.sopInstanceUID, frameIndex)) return;
      hgpLoadAndRender(controller, frameIndex);
    },
  });
}

// What other files use.
Object.assign(DV, { hgpShowHistogram, closeHistogram });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
