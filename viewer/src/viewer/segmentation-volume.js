/**
 * Which segmentations a pane shows in MPR and in 3D, and when it draws them again. gpu-segments.js draws them.
 *
 *   DV.segmentsForVolume(controller, fusion)   -> `segments` of GpuVolumeRenderer.drawPlane / drawVolume, or null when there are none.
 *                                                 What isn't read yet is asked for, from the plane on the screen outwards. Parametric maps are in it too
 *   DV.tellMapsInVolume(controller, segments)   once that is drawn: the pane's colour bars, and the values under the pointer
 *   DV.redrawSegmentsInVolume(controller)      the segmentations changed: draws the pane again with the next frame
 *   DV.imageOfVolume(controller)   -> {sop, frame} of an image that the MPR pane's volume is made of, or null
 *   DV.showSegmentInVolume(controller, record, plane)   moves the MPR plane there -> whether the pane shows the segmentation's place
 *
 * A segmentation belongs into every volume of its Frame of Reference: one that was made on a PET is also over the CT of the same
 * examination. Over a fused pane come those of the overlay too, through its registration, and only while the overlay itself may be shown:
 * a registration that nobody confirmed can be centimetres off.
 */
(function (DV) {
  "use strict";

  const text = (value) => (value == null ? "" : String(Array.isArray(value) ? value[0] : value).trim());

  /** The Frame of Reference of a series, and its patient: {frame, patient, series, study}. */
  function placeOf(entry, series) {
    const image = series && DV.getSeriesImageInstances(series)[0];
    if (!entry || !image) return null;
    const metadata = DV.findInstanceMetadataInStudy(entry.metadata, image.seriesInstanceUID, image.sopInstanceUID) || {};
    return { frame: text(metadata.FrameOfReferenceUID), patient: text((entry.metadata || {}).PatientID), series: series.seriesInstanceUID, study: entry.studyInstanceUID };
  }

  function isIn(record, place) {
    const { grid, on } = record.model;
    if (!place) return false;
    if (!grid.frameOfReference) return !!on && on.series === place.series;
    if (grid.frameOfReference !== place.frame) return false;
    return record.studyUid === place.study || (!!record.patientId && record.patientId === place.patient);
  }

  function segmentsForVolume(controller, fusion = null) {
    const store = DV.segmentations;
    const { studyEntry, selectedSeries, mprController: mpr } = controller;
    if (!store || !studyEntry || !selectedSeries) return null;
    const isSolid = mpr.isVolumeRendering();
    const show = isSolid ? mpr.vrSegments : "over";
    if (show === "off") return null;
    const own = placeOf(studyEntry, selectedSeries);
    const overlay = fusion && fusion.overlay && controller._fusion && controller._fusion.overlay;
    const other = overlay ? placeOf(overlay.studyEntry, overlay.seriesInfo) : null;
    // Of a store those that belong into the volume: [record, the matrix to its frame].
    const shownOf = (from) => {
      if (!from) return []; // a source that can't read any may have those that code made
      for (const uid of new Set([studyEntry.studyInstanceUID, ...(other ? [other.study] : [])])) {
        for (const record of from.records(uid)) if (record.visible && record.state === "listed") from.describe(record);
      }
      return from.all().filter((r) => r.visible && r.state === "ready" && (r.model.grid.kind === "planes" || r.model.isSurfaces)).flatMap((record) => {
        const isOwn = isIn(record, own);
        return isOwn || isIn(record, other) ? [[record, isOwn]] : [];
      });
    };
    const seriesOf = (isOwn) => (isOwn ? [studyEntry, selectedSeries, DV.mprSlices(controller, selectedSeries)] : [overlay.studyEntry, overlay.seriesInfo, overlay.seriesInfo.volumeSlices]);
    const maps = [];
    for (const [record, isOwn] of shownOf(DV.parametricMaps)) {
      const [map, style] = [DV.parametricMaps.mapOf(record), DV.parametricMaps.styleOf(record)];
      const volume = map && DV.parametricMaps.volumeOf(record, nearestPlane(record, isOwn ? mpr.origin : null), DV.mapPlanesOnGpu(mpr.gpuRenderer, record));
      if (volume && style) maps.push({ record, map, style, volume, matrix: isOwn ? null : fusion.overlay.matrix, known: DV.parametricMaps.placesOfSource(record), without: DV.parametricMaps.outsideVolume(record, ...seriesOf(isOwn)) });
    }
    const items = [];
    for (const [record, isOwn] of shownOf(store)) {
      const { isSurfaces } = record.model;
      if (!isSurfaces) store.want(record, nearestPlane(record, isOwn ? mpr.origin : null));
      items.push({ model: record.model, matrix: isOwn ? null : fusion.overlay.matrix, known: isSurfaces ? [] : store.placesOfSource(record), without: isSurfaces ? null : store.outsideVolume(record, ...seriesOf(isOwn)) });
    }
    if (!items.length && !maps.length) return null;
    return { items, maps, style: store.style, only: show === "only" };
  }

  function tellMapsInVolume(controller, segments) {
    controller.mprController._showsSegments = !!segments;
    if (!controller.segmentationLayer) return;
    const { mprController: mpr } = controller;
    const maps = (segments && segments.maps) || [];
    // Of the plane as it was drawn. In 3D a pixel is of no one place.
    const { origin, spacingMm, slabThicknessMm: slab } = mpr;
    const [rowDir, colDir] = [mpr.rowDir, mpr.colDir].map((v) => DV.normalize3(v));
    const normal = [1, 2, 0].map((a, i) => rowDir[a] * colDir[(i + 2) % 3] - rowDir[(i + 2) % 3] * colDir[a]);
    const { width, height } = controller.getViewportSize();
    const valuesAt = ([x, y]) => {
      const point = origin.map((v, i) => v + rowDir[i] * (x - width / 2) * spacingMm + colDir[i] * (y - height / 2) * spacingMm);
      return maps.map((item) => ({ ...item, value: DV.mapValueInPlane(item, { point, normal, slab }) }));
    };
    controller.segmentationLayer.maps.update([{ maps, valuesAt: mpr.isVolumeRendering() ? null : valuesAt }]);
  }

  function nearestPlane(record, origin) {
    const { planes } = record.model.grid;
    const first = planes.find((p) => p.geometry);
    if (!origin || !first) return record.loading ? record.loading.at : 0;
    const { row, column } = first.geometry;
    const normal = [row[1] * column[2] - row[2] * column[1], row[2] * column[0] - row[0] * column[2], row[0] * column[1] - row[1] * column[0]];
    const at = (p) => p[0] * normal[0] + p[1] * normal[1] + p[2] * normal[2];
    const s = at(origin);
    let best = 0;
    let least = Infinity;
    planes.forEach((p, i) => {
      const away = p.geometry ? Math.abs(at(p.geometry.position) - s) : Infinity;
      if (away < least) [least, best] = [away, i];
    });
    return best;
  }

  function redrawSegmentsInVolume(controller) {
    const mpr = controller.mprController;
    if (!mpr || !mpr.active || mpr._segmentsQueued || controller.destroyed) return;
    mpr._segmentsQueued = true;
    (controller.win || window).requestAnimationFrame(() => {
      mpr._segmentsQueued = false;
      if (!controller.destroyed && mpr.active && !mpr.gpuMode) mpr.drawAgainWhileFilling();
      if (controller.destroyed || !mpr.active || !mpr.gpuMode || mpr.buildingVolume || !mpr.gpuRenderer || !mpr.gpuRenderer.volumeMeta) return;
      const now = !!segmentsForVolume(controller, mpr.isVolumeRendering() ? null : mpr._fusionParams());
      if (!now && !mpr._showsSegments) return;
      if (DV.pruneSegmentTextures && DV.segmentations) {
        const held = new Set([...DV.segmentations.all(), ...(DV.parametricMaps ? DV.parametricMaps.all().filter((r) => r.visible) : [])].map((r) => r.model).filter(Boolean));
        DV.pruneSegmentTextures(mpr.gpuRenderer, (model, layer) => held.has(model) && (!layer || model.layers.includes(layer)));
      }
      if (mpr.isVolumeRendering()) {
        mpr._drawGpuVolume("full");
        if (DV.paintVolumePanel && controller._updateMprToolControls) controller._updateMprToolControls();
      } else mpr._drawGpuPlane();
    });
  }

  function imageOfVolume(controller) {
    const { studyEntry: entry, selectedSeries: series, mprController: mpr } = controller;
    const meta = mpr && mpr.gpuRenderer && mpr.gpuRenderer.volumeMeta;
    if (!entry || !series) return null;
    const selected = controller.getSelectedImageInstance && controller.getSelectedImageInstance();
    const isOf = (inst, frame) => {
      const { geometry, columns, rows } = DV.segmentationImageOf(inst.sopInstanceUID, frame, DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID));
      if (!geometry || !meta) return !!geometry;
      // The series may have others besides, of another direction: a localizer.
      const { x, y } = DV.pxpVoxelFromPatientPoint(meta, geometry.position);
      const along = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      return along(geometry.row, meta.rowDir) > 0.999 && Math.abs(x) < 1 && Math.abs(columns * geometry.spacing[1] - meta.width * meta.colSpacingMm) < geometry.spacing[1] * 2 && rows > 0 && Number.isFinite(y);
    };
    if (selected && isOf(selected, controller.selectedFrameIndex || 0)) return { sop: selected.sopInstanceUID, frame: controller.selectedFrameIndex || 0 };
    const other = DV.getSeriesImageInstances(series).find((inst) => isOf(inst, 0));
    return other ? { sop: other.sopInstanceUID, frame: 0 } : null;
  }

  function showSegmentInVolume(controller, record, plane, slot = null) {
    const mpr = controller.mprController;
    if (!mpr || !mpr.active || !isIn(record, placeOf(controller.studyEntry, controller.selectedSeries))) return false;
    if (mpr.isVolumeRendering()) return true;
    const point = record.model.middleOf(plane, slot);
    if (point) mpr.setDepthFromPatientPoint(point);
    return !!point;
  }

  Object.assign(DV, { segmentsForVolume, tellMapsInVolume, imageOfVolume, redrawSegmentsInVolume, showSegmentInVolume });
  if (typeof module !== "undefined" && module.exports) module.exports = { segmentsForVolume, nearestPlane };
})((globalThis.DV = globalThis.DV || {}));
