/**
 * What a study has beside its images: presentation states, key images, segmentations, parametric maps, CAD results and documents, and which images each is
 * of. The one place that knows it: the icons over an image and on a thumbnail, the menu "On this image", and session.objects all ask here.
 *
 * DV.studyObjects
 *   list(entry)   the study's objects, in the order of its series:
 *       { kind, sop, sops, study, seriesUid, seriesIndex, name, date, images, canShow, reason }
 *         kind     "presentation-state" | "segmentation" | "parametric-map" | "cad" | "key-images" | "document" | "other"
 *         sops     its objects: presentation states that were saved together are one to the reader
 *         date     "2026-12-29T13:51", "2026-12-29" or ""
 *         images   Map: SOP Instance UID -> its frames from 0 (a Set), or null for all of them. What the headers say.
 *         reason   why it can't be shown, "" when it can
 *   onPane(controller)      [{ object, isOn, canShow, reason }]   what is of the images that a pane shows, whether it is on or not
 *   onSeries(entry, series) [{ object, isOn, canShow, reason }]   the same of a whole series, by the headers alone
 *   statusOf(object)        { isOn, canShow, reason } as it is now, in any pane. One can be on with a reason: not all of it is seen
 *   isShown(object)         whether it is on in any pane; isShownIn(controller, object): in that one
 *   setShown(object, on, controller, by)  -> Promise<boolean>     a presentation state, key images and a document in that pane; the rest everywhere
 *   isTogether(object)      whether several of its kind can be on at once, everywhere: segmentations, maps, CAD marks
 *   setAllShown(objects, on, controller)  -> Promise
 *   isShownItself(object)   whether a click on its name shows it alone, whichever of its series it is; of the rest the series
 *   menuState(controller)   the menu "On this image" (viewport-context-menu.js), or null
 *   perform(id, controller) what was chosen in it
 *   PaneIcons               the icons over a pane's image: nothing longer goes there; namesOf(kind): what one of them stands for
 * The reader's own key images (key-images.js) are as they are marked now, whether they are stored yet or not: onPane and onSeries have them as one object.
 * An overlay plane of the images (overlay-planes.js, kind "overlay-plane") is no object of the study: onPane and onSeries have it, list doesn't.
 *   follow(store)           a store of segmentations or maps: what is on in it
 *   changed()               what is on may be another: the thumbnails and the listeners are told, once
 *   on(fn) -> off           after changed()
 */
(function (DV) {
  "use strict";

  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const ICONS = { "presentation-state": "adjust", segmentation: "clone", "parametric-map": "fire", cad: "bullseye", "key-images": "star", "overlay-plane": "object-group" };
  const ON_IMAGES = Object.keys(ICONS); // in this order
  const MAMMOGRAPHY_CAD = "1.2.840.10008.5.1.4.1.1.88.50";
  const OTHER_CAD = new Set(["1.2.840.10008.5.1.4.1.1.88.65", "1.2.840.10008.5.1.4.1.1.88.69"]); // chest, colon
  // A key object selection that sorts images out: it says nothing good about them.
  const REJECTIONS = new Set(["113001", "113037", "113038", "113039"]);

  const listOf = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
  const textOf = (v) => String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
  const headerOf = (entry, sop) => DV.findInstanceMetadataInStudy(entry.metadata, null, sop);

  function dateOf(...pairs) {
    for (const [date, time] of pairs) {
      const d = textOf(date).match(/^(\d{4})[.-]?(\d{2})[.-]?(\d{2})/);
      if (!d) continue;
      const at = textOf(time) || textOf(date).slice(8);
      const h = at.match(/^(\d{2}):?(\d{2})/);
      return `${d[1]}-${d[2]}-${d[3]}${h ? `T${h[1]}:${h[2]}` : ""}`;
    }
    return "";
  }
  const written = (h) => dateOf(
    [h.PresentationCreationDate, h.PresentationCreationTime], [h.ContentDate, h.ContentTime], [h.StructureSetDate, h.StructureSetTime],
    [h.InstanceCreationDate, h.InstanceCreationTime], [h.SeriesDate, h.SeriesTime],
  );

  const conceptOf = (header) => listOf(header.ConceptNameCodeSequence)[0] || {};

  // Every image that a header names, wherever it does. Those that aren't in the study do no harm: nothing asks for them.
  function namedIn(node, out = new Map()) {
    if (Array.isArray(node)) for (const one of node) namedIn(one, out);
    else if (node && typeof node === "object") {
      const sop = textOf(node.ReferencedSOPInstanceUID);
      if (sop) out.set(sop, null);
      for (const value of Object.values(node)) if (value && typeof value === "object") namedIn(value, out);
    }
    return out;
  }

  // The images of a key object selection, with the frames that it names.
  function keyImagesOf(nodes, out = new Map()) {
    for (const node of listOf(nodes)) {
      const ref = textOf(node.ValueType) === "IMAGE" ? listOf(node.ReferencedSOPSequence)[0] : null;
      const sop = ref ? textOf(ref.ReferencedSOPInstanceUID) : "";
      if (sop) {
        const frames = listOf(ref.ReferencedFrameNumber).flatMap((v) => String(v).split("\\")).map((v) => Number(v) - 1).filter((n) => Number.isInteger(n) && n >= 0);
        if (!frames.length) out.set(sop, null);
        else if (out.get(sop) !== null) out.set(sop, new Set([...(out.get(sop) || []), ...frames]));
      }
      keyImagesOf(node.ContentSequence, out);
    }
    return out;
  }
  function firstText(nodes) {
    for (const node of listOf(nodes)) {
      const own = textOf(node.ValueType) === "TEXT" ? textOf(node.TextValue) : "";
      const found = own || firstText(node.ContentSequence);
      if (found) return found;
    }
    return "";
  }

  // ---- the study's objects ----

  const known = new WeakMap(); // seriesList -> { metadata, objects }

  // Of a study whose metadata is still the old one: its objects that have other content by now, or are gone. Nothing speaks for them.
  // Also of one that could not be read when it came anew: the header here is what it said before.
  const outdated = new WeakMap(); // study entry -> Set of SOP Instance UIDs
  const failing = new WeakMap(); // study entry -> the same, once the metadata was read again
  const hasFailed = (entry, sop) => {
    const source = DV.studyArrival && DV.studyArrival.source;
    const state = source && typeof source.instanceState === "function" ? source.instanceState(entry.studyInstanceUID, sop) : null;
    return !!state && state.state === "failed";
  };

  function list(entry) {
    const all = allOf(entry);
    const [gone, failed] = [outdated, failing].map((of) => (entry && of.get(entry)) || null);
    if (!gone && !failed) return all;
    const isIn = ({ sops }, of, is = () => true) => !!of && sops.some((sop) => of.has(sop) && is(sop));
    return all.filter((object) => !isIn(object, gone)).map((object) => (isIn(object, failed, (sop) => hasFailed(entry, sop)) ? unread(entry, object) : object));
  }

  // One that failed is still of the study, and says no more than its series does.
  function unread(entry, object) {
    const { seriesDescription, seriesNumber } = entry.seriesList[object.seriesIndex];
    return { ...object, name: textOf(seriesDescription) || t("Series {number}", { number: seriesNumber }), date: "", images: new Map(), canShow: false, reason: "" };
  }

  function allOf(entry) {
    if (!entry || !entry.metadata || !entry.seriesList) return [];
    const had = known.get(entry.seriesList);
    if (had && had.metadata === entry.metadata) return had.objects;
    const objects = entry.seriesList.flatMap((series, seriesIndex) => {
      try {
        return objectsOf(entry, series, seriesIndex);
      } catch (error) {
        console.error("[viewer] what a series has can't be listed", error); // one odd object must not take the others away
        return [];
      }
    });
    tellApart(objects);
    known.set(entry.seriesList, { metadata: entry.metadata, objects });
    return objects;
  }

  function objectsOf(entry, series, seriesIndex) {
    const about = textOf(series.seriesDescription);
    const base = { study: entry.studyInstanceUID, seriesUid: series.seriesInstanceUID, seriesIndex, canShow: true, reason: "", images: new Map() };
    const one = (kind, sop, header, more) => ({ ...base, kind, sop, sops: [sop], name: about || textOf(header.ContentDescription) || textOf(header.ContentLabel), date: written(header), ...more });
    const out = [];
    const states = DV.getSeriesPrInstances(series);
    if (states.length) {
      const seen = new Set();
      for (const state of DV.getDisplayablePresentationStateInstances(series, entry)) {
        const sops = state.prMetadataList.map((pr) => textOf(pr.SOPInstanceUID));
        for (const sop of sops) seen.add(sop);
        const header = state.prMetadata;
        const images = new Map([...state.plan.referencedSopSet].map((sop) => [sop, null]));
        out.push(one("presentation-state", state.sopInstanceUID, header, { sops, images, name: textOf(header.ContentDescription) || about || state.label || textOf(header.ContentLabel) }));
      }
      // One of other states is their bookkeeping, and nothing to look at.
      const left = states.filter((inst) => !seen.has(inst.sopInstanceUID) && !(inst.prGroup && inst.prGroup.displayable === false));
      if (left.length) {
        const reason = DV.whyNoPresentationState(series, entry) === "none" ? t("It names no image") : t("Its images aren't in this study");
        for (const { sopInstanceUID: sop } of left) out.push(one("presentation-state", sop, headerOf(entry, sop) || {}, { canShow: false, reason }));
      } else if (!seen.size) {
        // A series of nothing else is there all the same, and says what it is.
        const [{ sopInstanceUID: sop }] = states;
        out.push(one("presentation-state", sop, headerOf(entry, sop) || {}, { sops: states.map((inst) => inst.sopInstanceUID), canShow: false, reason: DV.whyNoPresentationState(series, entry) === "none" ? t("It names no image") : t("This presentation state refers only to other presentation states, not to images.") }));
      }
    }
    const reports = DV.cadMarks ? DV.cadMarks.reportSopsOf(entry) : new Set();
    for (const inst of series.instances || []) {
      const { sopInstanceUID: sop, kind } = inst;
      if (!sop || kind === "image" || kind === "pr") continue;
      const header = headerOf(entry, sop) || {};
      const sopClass = textOf(inst.sopClassUID || header.SOPClassUID);
      if (DV.segmentations && DV.segmentations._isMine(inst)) out.push(one("segmentation", sop, header, { images: namedIn(header), name: about || textOf(header.StructureSetLabel) || textOf(header.ContentDescription) || t("Segmentation") }));
      else if (DV.parametricMaps && DV.parametricMaps._isMine(inst)) out.push(one("parametric-map", sop, header, { images: namedIn(header), name: about || textOf(header.ContentDescription) || t("Parametric map") }));
      else if (kind === "kos") {
        const { CodeValue: code, CodeMeaning: meaning } = conceptOf(header);
        const isRejection = REJECTIONS.has(textOf(code));
        const said = firstText(header.ContentSequence);
        const title = textOf(meaning) || about || t("Key images");
        out.push(one("key-images", sop, header, { images: isRejection ? new Map() : keyImagesOf(header.ContentSequence), name: said ? t("{title}: {text}", { title, text: said }) : title }));
      } else if (sopClass === MAMMOGRAPHY_CAD && reports.has(sop)) out.push(one("cad", sop, header, { name: about || t("CAD results") }));
      else if (OTHER_CAD.has(sopClass)) out.push(one("cad", sop, header, { images: namedIn(header.ContentSequence), name: about || t("CAD results"), canShow: false, reason: t("It opens as a report") }));
      else if (kind === "sr" || kind === "pdf") out.push(one("document", sop, header, { name: textOf(header.DocumentTitle) || about || textOf(conceptOf(header).CodeMeaning) || t("Document") }));
      else out.push(one("other", sop, header, { canShow: false, reason: t("The viewer can't show this kind of object"), name: about || t("Series {number}", { number: series.seriesNumber }) }));
    }
    return out;
  }

  // Two of one name are told apart by when they were written.
  function tellApart(objects) {
    const same = new Map();
    for (const object of objects) {
      const key = `${object.kind}|${object.name}`;
      if (!same.has(key)) same.set(key, []);
      same.get(key).push(object);
    }
    for (const group of same.values()) {
      if (group.length < 2) continue;
      group.forEach((object, i) => {
        const at = object.date.replace("T", " ");
        const isOwn = at && group.every((other) => other === object || other.date !== object.date);
        object.name = isOwn ? `${object.name} · ${at}` : `${object.name} · ${i + 1}/${group.length}`;
      });
    }
  }

  // ---- what is on ----

  const storeOf = (object) => (object.kind === "segmentation" ? DV.segmentations : object.kind === "parametric-map" ? DV.parametricMaps : null);
  // Of its study's list alone: one that was saved over has none.
  const recordOf = (object) => object.record || (storeOf(object) ? storeOf(object).records(object.study).find((r) => r.id === object.sop || r.sop === object.sop) || storeOf(object).joinedInto(object.sop) : null) || null;
  const panes = () => ((DV.viewportGrid && DV.viewportGrid.controllers) || []).filter((c) => c && !c.destroyed && c.studyEntry);
  const cadOf = (object) => ({ studyStore: DV.studyStore, studyEntry: { studyInstanceUID: object.study } });

  function isOnIn(controller, object) {
    if (object.kind === "presentation-state") return !!controller.activePresentationStatePlan && object.sops.some((sop) => controller.activePresentationStateSops.includes(sop));
    if (!["key-images", "document", "cad"].includes(object.kind)) return false;
    const shown = controller.shownDocument && controller._originalSeriesInfo() ? controller.shownDocument() : null;
    return !!shown && shown.sopInstanceUID === object.sop;
  }

  const isBadRecord = ({ state }) => state === "unshown" || state === "failed";
  function statusOf(object) {
    if (object.kind === "overlay-plane") return { isOn: object.canShow ? DV.overlayPlanes.isOn(object) : object.isInPicture, canShow: object.canShow, reason: object.reason };
    const record = recordOf(object);
    if (record) {
      const canShow = !isBadRecord(record);
      return { isOn: record.visible && canShow, canShow, reason: record.problem || (record.isPartial ? t("Too large to show whole") : "") };
    }
    const { canShow, reason } = object;
    if (object.kind === "cad" && canShow) return { isOn: DV.cadMarks.isOn(cadOf(object)), canShow, reason };
    return { isOn: panes().some((controller) => controller.studyEntry.studyInstanceUID === object.study && isOnIn(controller, object)), canShow, reason };
  }
  const isShown = (object) => statusOf(object).isOn;
  // A CAD report at the images with `headers`: some of its marks may have no place there.
  const statusOfCad = (entry, object, headers) => ({ ...statusOf(object), ...(headers.some((header) => DV.cadMarks.isUnplaced(entry, object.sop, header)) ? { reason: t("Some marks can't be placed on this version of the image") } : {}) });
  const ofSlide = (object, status) => (object.kind === "presentation-state" ? { ...status, canShow: false, reason: t("Presentation states of slides can't be shown yet") } : status);

  // ---- what is of an image ----

  const isNamed = ({ images }, sop, frame) => images.has(sop) && (images.get(sop) === null || frame == null || images.get(sop).has(frame));

  // The segmentations and maps of the reader's own that aren't in the study yet, and those of another study on these images.
  function unlisted(entry) {
    const out = [];
    for (const [kind, store] of [["segmentation", DV.segmentations], ["parametric-map", DV.parametricMaps]]) {
      if (!store) continue;
      store.records(entry.studyInstanceUID);
      const listed = new Set(list(entry).filter((object) => object.kind === kind).map((object) => object.sop));
      for (const record of store.all()) {
        if (listed.has(record.id) || listed.has(record.sop)) continue;
        out.push({ kind, sop: record.sop || "", sops: [], id: record.id, record, study: record.studyUid, seriesUid: record.seriesUid, seriesIndex: -1, name: record.title, date: "", images: new Map(), canShow: true, reason: "" });
      }
    }
    return out;
  }

  // The study's objects with the reader's own key images as they are now, in place of the notes that they are stored in.
  function current(entry) {
    const all = list(entry);
    const own = DV.KeyImages && DV.KeyImages.own ? DV.KeyImages.own() : null;
    if (!own || !entry || own.studyUid !== entry.studyInstanceUID || !(own.count || own.notes.size)) return all;
    const isOwn = (object) => object.kind === "key-images" && own.notes.has(object.sop);
    const note = own.isHeld ? null : all.findLast(isOwn);
    const others = own.isHeld ? all : all.filter((object) => !isOwn(object));
    if (!own.count) return others;
    const mine = note ? { ...note, images: own.images } : {
      kind: "key-images", sop: "", sops: [], id: "own-key-images", study: entry.studyInstanceUID, seriesUid: "", seriesIndex: -1, name: own.name, date: "", images: own.images, canShow: false, reason: "",
    };
    return [...others, mine];
  }

  // Whether one that is read is drawn in a plane or a volume of these images of `entry`: it lies on them, or in their space.
  function isOfVolume({ state, slide, model, studyUid, patientId }, { entry, sops: series }) {
    if (state !== "ready" || slide || !model) return false;
    if (studyUid !== entry.studyInstanceUID && (!patientId || patientId !== textOf((entry.metadata || {}).PatientID))) return false;
    const { frameOfReference, planes = [] } = model.grid;
    const header = frameOfReference ? headerOf(entry, series[0]) : null;
    if (header && textOf(header.FrameOfReferenceUID)) return textOf(header.FrameOfReferenceUID) === frameOfReference;
    const all = new Set(series);
    return planes.some((plane) => (plane.sources || []).some(({ sop }) => all.has(sop)));
  }

  const TOOL = { cad: "cad", "overlay-plane": "overlay" }; // hidden with it
  const isOnImages = ({ kind }) => ON_IMAGES.includes(kind) && !(TOOL[kind] && DV.viewerConfig && DV.viewerConfig.toolOff && DV.viewerConfig.toolOff(TOOL[kind]));

  // The overlay planes of images: [{ header, frame }], frame null when none in particular is asked about. One for each group of a series.
  function planesOn(entry, images) {
    const store = DV.overlayPlanes;
    if (!store || !isOnImages({ kind: "overlay-plane" })) return [];
    const { studyInstanceUID: study } = entry;
    const found = new Map();
    for (const { header, frame } of images) {
      const planes = header ? DV.overlayPlanesOf(header) : [];
      const series = textOf(header && header.SeriesInstanceUID);
      planes.forEach(({ group, name, isActiveArea }, i) => {
        const id = `overlay:${series}:${group}`;
        const had = found.get(id);
        const reason = !store.canRead ? (i ? t("The server doesn't give it") : t("The server draws it into the picture")) : frame === null ? "" : store.reasonOf(study, header, frame, group);
        // Of several tiles one that has it is enough.
        if (had && (had.canShow || reason)) return;
        found.set(id, { kind: "overlay-plane", id, sop: "", sops: [], study, seriesUid: series, series, seriesIndex: -1, group, isActiveArea, isInPicture: !store.canRead && !i, name, date: "", images: new Map(), canShow: !reason, reason });
      });
    }
    return [...found.values()].sort((a, b) => a.group - b.group).map((object) => ({ object, ...statusOf(object) }));
  }

  // Whether a segmentation or a map has something at what the pane shows.
  function isRecordOf(object, record, study, shown) {
    const store = storeOf(object);
    const named = { has: (sop) => object.images.has(sop) };
    return shown.some(({ image, slide, series }) => {
      if (slide) {
        if (record.state === "listed") store.describe(record);
        return record.state === "ready" ? !!record.slide && !!store.placeOnSlide(record, slide.place) : slide.sops.some((sop) => object.images.has(sop));
      }
      if (series) return isOfVolume(record, series) || series.sops.some((sop) => object.images.has(sop));
      return store.isOf(record, study, image, named);
    });
  }

  // The series that is fused over a pane's planes, while it is drawn where it belongs: { studyEntry, seriesInfo }, or null. In 3D none is.
  function overlayOn({ mprController: mpr, _fusion: fusion }) {
    if (!mpr || !mpr.active || mpr.isVolumeRendering() || !fusion || !fusion.active || !fusion.overlay || fusion.overlay.hidden) return null;
    return fusion.isOfShown() && fusion.isAligned() ? fusion.overlay : null;
  }

  // The images that a pane shows: [{ sop, frame, image, metadata } | { slide: { place, sops } } | { series: { entry, sops } }].
  function shownIn(controller) {
    const { measureOverlay: overlay, selectedSeries } = controller;
    if (!overlay || !controller.studyEntry || !selectedSeries) return [];
    // Planes and 3D are of whole series. Nothing can be measured in 3D: the measurements know no image there.
    if (controller.mprController && controller.mprController.active) {
      const fused = overlayOn(controller);
      return [[controller.studyEntry, selectedSeries], ...(fused ? [[fused.studyEntry, fused.seriesInfo]] : [])]
        .map(([entry, series]) => ({ sop: null, frame: null, series: { entry, sops: DV.getSeriesImageInstances(series).map((inst) => inst.sopInstanceUID) } }));
    }
    return overlay._shownContexts().map((ctx) => {
      if (ctx.mode === "slide") {
        const slide = DV.segmentationSlideOf ? DV.segmentationSlideOf(controller) : null;
        const { levels = [], members = [] } = selectedSeries.slide || {};
        const sops = [...levels, ...members].map((inst) => inst && inst.sopInstanceUID).filter(Boolean);
        return { sop: ctx.sopUid, frame: null, slide: { place: slide, sops } };
      }
      return { sop: ctx.sopUid, frame: ctx.frameIndex, metadata: ctx.metadata, image: DV.segmentationImageOf(ctx.sopUid, ctx.frameIndex, ctx.metadata) };
    });
  }

  function onPane(controller) {
    const shown = shownIn(controller);
    if (!shown.length) return [];
    const { studyEntry: entry } = controller;
    const flat = shown.filter((one) => !one.series);
    const out = [];
    const seen = new Set(); // the files of one pyramid are one
    // Of another study that is fused over this one, what is drawn with its series.
    const others = shown.filter(({ series }) => series && series.entry !== entry).flatMap(({ series }) => list(series.entry).filter((object) => recordOf(object)));
    for (const object of [...current(entry), ...others, ...unlisted(entry)]) {
      if (!isOnImages(object)) continue;
      const record = recordOf(object);
      if (record) {
        if (seen.has(record)) continue;
        seen.add(record);
        if (!isRecordOf(object, record, entry.studyInstanceUID, shown)) continue;
        out.push({ object: record.state === "ready" ? { ...object, name: record.title || object.name } : object, ...statusOf(object) });
        continue;
      }
      if (object.kind === "cad" && object.canShow) {
        const about = flat.map(({ metadata }) => metadata).filter((header) => header && DV.cadMarks.isAbout(entry, object.sop, header));
        if (about.length) out.push({ object, ...statusOfCad(entry, object, about) });
        continue;
      }
      const isOf = flat.some(({ sop, frame, slide }) => (slide ? slide.sops.some((one) => object.images.has(one)) : isNamed(object, sop, frame)));
      if (!isOf) continue;
      const status = { ...statusOf(object), isOn: isOnIn(controller, object) };
      out.push({ object, ...(flat.some(({ slide }) => slide) ? ofSlide(object, status) : status) });
    }
    out.push(...planesOn(entry, flat.filter(({ slide }) => !slide).map(({ metadata: header, frame }) => ({ header, frame }))));
    return out.sort((a, b) => ON_IMAGES.indexOf(a.object.kind) - ON_IMAGES.indexOf(b.object.kind));
  }

  function onSeries(entry, series) {
    const images = new Set(DV.getSeriesImageInstances(series).map((inst) => inst.sopInstanceUID));
    if (!images.size && !series.slide) return [];
    const isIn = (sop) => images.has(sop) || (!!series.slide && DV.slideOwnsSop(series, sop));
    const seen = new Set();
    const planes = series.slide ? [] : planesOn(entry, [...images].map((sop) => ({ header: headerOf(entry, sop), frame: null })));
    const objects = current(entry).flatMap((object) => {
      if (!isOnImages(object)) return [];
      if (object.kind === "cad" && object.canShow) {
        const about = [...images].map((sop) => headerOf(entry, sop) || {}).filter((header) => DV.cadMarks.isAbout(entry, object.sop, header));
        return about.length ? [{ object, ...statusOfCad(entry, object, about) }] : [];
      }
      const record = recordOf(object);
      const on = record && record.model && record.model.on;
      if (!(!!on && !object.images.size && on.series === series.seriesInstanceUID) && ![...object.images.keys()].some(isIn)) return [];
      if (record && seen.has(record)) return [];
      seen.add(record);
      return [{ object, ...(series.slide ? ofSlide(object, statusOf(object)) : statusOf(object)) }];
    });
    return [...objects, ...planes];
  }

  // ---- turning on and off ----

  async function openDocument(object, controller) {
    const grid = DV.viewportGrid;
    if (!grid || !controller) return false;
    if (controller.studyEntry && controller.studyEntry.studyInstanceUID === object.study) {
      await controller._selectSeriesIndex(object.seriesIndex, { byReader: true, document: { sops: [object.sop] } });
    } else {
      await grid.activateSeriesInPane(grid.controllers.indexOf(controller), object.study, object.seriesIndex);
      if (controller.destroyed || !controller.studyEntry || controller.studyEntry.studyInstanceUID !== object.study) return false;
      if (!isOnIn(controller, object)) await controller._selectSeriesIndex(object.seriesIndex, { byReader: true, document: { sops: [object.sop] } });
    }
    return isOnIn(controller, object);
  }

  // Key images: the pane has these alone, or its series again, at the same image if that is one of both.
  async function showKeyImages(object, on, controller) {
    const at = controller.isImageSelectionActive() ? controller.getSelectedImageInstance() : null;
    const frame = controller.selectedFrameIndex;
    const isSame = !!controller.studyEntry && controller.studyEntry.studyInstanceUID === object.study;
    const place = !on && at ? controller.findSeriesAndImageIndexForSop(at.sopInstanceUID) : null;
    if (!on && !place) return false;
    const opening = on ? openDocument(object, controller) : controller._selectSeriesIndex(place.seriesIndex, { byReader: true });
    if (isSame && at && typeof controller.holdImage === "function") controller.holdImage();
    // What is selected by now is what is being opened; anything else after it is the reader's, also when they come back to it.
    const selected = () => [controller.selectedSeries, controller.selectedSeriesImageIndex, controller.selectedFrameIndex];
    const opened = selected();
    let isMoved = false;
    const watch = () => { isMoved = isMoved || !selected().every((v, i) => v === opened[i]); };
    controller.selectionWatches.add(watch);
    try {
      await opening;
      watch();
    } finally {
      controller.selectionWatches.delete(watch);
    }
    if (isSame && at && !isMoved && !controller.destroyed && controller.isImageSelectionActive()) {
      const images = DV.getSeriesImageInstances(controller.selectedSeries);
      const isThere = (inst) => inst.sopInstanceUID === at.sopInstanceUID;
      const own = images.findIndex((inst) => isThere(inst) && (inst.initialFrameIndex || 0) === frame);
      const index = own >= 0 ? own : images.findIndex(isThere);
      if (index >= 0 && (index !== controller.selectedSeriesImageIndex || (!on && frame !== controller.selectedFrameIndex))) {
        controller.selectedSeriesImageIndex = index;
        controller.selectedFrameIndex = on ? images[index].initialFrameIndex || 0 : frame;
        controller.applyDefaultFrameRateForSelection();
        controller.onSelectionChanged();
        await controller.renderCurrentSeriesImage();
      }
    }
    return isOnIn(controller, object) === on;
  }

  async function setShown(object, on, controller, by = "reader") {
    const record = recordOf(object);
    if (record) {
      if (isBadRecord(record)) return false;
      return storeOf(object).setVisible(object.kind === "segmentation" ? { segmentation: record.id } : { parametricMap: record.id }, on, by);
    }
    if (object.kind === "document" || (object.kind === "cad" && !object.canShow)) return on ? openDocument(object, controller) : false;
    if (!object.canShow) return false;
    if (object.kind === "overlay-plane") {
      DV.overlayPlanes.setOn(object, on);
      return true;
    }
    if (object.kind === "cad") {
      DV.cadMarks.show(cadOf(object), on);
      changed();
      return true;
    }
    if (!controller) return false;
    if (object.kind === "key-images") return showKeyImages(object, on, controller);
    if (object.kind !== "presentation-state") return false;
    if (!on) return isOnIn(controller, object) ? controller.hidePresentationState() : true;
    if (!controller.studyEntry || controller.studyEntry.studyInstanceUID !== object.study) {
      const grid = DV.viewportGrid;
      await grid.activateSeriesInPane(grid.controllers.indexOf(controller), object.study, object.seriesIndex);
      if (controller.destroyed || !controller.studyEntry || controller.studyEntry.studyInstanceUID !== object.study) return false;
      if (isOnIn(controller, object)) return true;
    }
    return controller.showPresentationState(object.sop);
  }

  const isTogether = (object) => ["segmentation", "parametric-map", "cad", "overlay-plane"].includes(object.kind) && object.canShow && statusOf(object).canShow;
  const isShownItself = ({ kind, canShow }) => canShow && ["presentation-state", "key-images", "document"].includes(kind);
  const setAllShown = (objects, on, controller) => Promise.all(objects.filter((object) => isShown(object) !== on).map((object) => setShown(object, on, controller)));

  // ---- the menu "On this image" ----

  const idOf = (object) => object.id || object.sop;
  const canOpen = (object) => object.kind === "cad" && !object.canShow;

  // Of the whole series in the pane, also what isn't of this image: those that can be turned on and off together.
  function togetherOn(controller, all) {
    const { studyEntry: entry, selectedSeries: series } = controller;
    const of = new Map([...all, ...onSeries(entry, series)].filter(({ object, canShow }) => canShow && isTogether(object)).map(({ object }) => [idOf(object), object]));
    return [...of.values()];
  }

  function menuState(controller) {
    const all = onPane(controller);
    if (!all.length) return null;
    const items = [{ id: "title", label: t("On this image"), disabled: true }];
    const say = (id, label) => items.push({ id, label, disabled: true, isNote: true });
    const together = togetherOn(controller, all);
    if (together.length > 1) items.push({ id: "all", label: together.every(isShown) ? t("Turn all off") : t("Turn all on") });
    for (const { object, isOn, canShow, reason } of all) {
      const id = `object:${idOf(object)}`;
      const icon = ICONS[object.kind];
      if (canOpen(object)) items.push({ id, icon, label: t("{name} (opens as a report)", { name: object.name }) });
      else items.push({ id, icon, label: object.name, checkable: canShow, checked: isOn, disabled: !canShow });
      if (!canOpen(object) && reason) say(`${id}:why`, reason);
      const notes = !isOn ? [] : object.kind === "presentation-state" ? controller.presentationStateNotes().lines : object.kind === "key-images" ? controller.keyImageNotes : [];
      notes.forEach((line, i) => say(`${id}:${i}`, line));
    }
    if (all.some(({ object, canShow }) => object.kind === "overlay-plane" && canShow)) items.push({ id: "overlays-at-first", label: t("Overlays on from the start"), checkable: true, checked: DV.overlayPlanes.isShownAtFirst });
    return { items, cad: all.some(({ object, isOn }) => object.kind === "cad" && isOn) };
  }

  async function perform(id, controller) {
    if (id === "all") {
      const together = togetherOn(controller, onPane(controller));
      await setAllShown(together, !together.every(isShown), controller);
      return true;
    }
    if (id === "overlays-at-first") {
      DV.overlayPlanes.showAtFirst(!DV.overlayPlanes.isShownAtFirst);
      return true;
    }
    const found = id.startsWith("object:") && onPane(controller).find(({ object }) => idOf(object) === id.slice(7));
    if (!found) return false;
    const { object, isOn } = found;
    return setShown(object, canOpen(object) || !isOn, controller);
  }

  // ---- the icons ----

  /** What icons say `all` (onPane, onSeries): one for each kind, { kind, isOn, count, isBad }. */
  function iconsOf(all) {
    return ON_IMAGES.map((kind) => {
      const of = all.filter(({ object }) => object.kind === kind);
      return { kind, count: of.length, isOn: of.some(({ isOn }) => isOn), isBad: of.some(({ reason, object }) => !!reason && !canOpen(object)) };
    }).filter(({ count }) => count);
  }
  const iconHtml = ({ kind, isOn, count }) => `<i class="fas fa-${ICONS[kind]}${isOn ? " is-on" : ""}" data-object-kind="${kind}" aria-hidden="true"></i>${count > 1 ? `<small aria-hidden="true">${count}</small>` : ""}`;
  // `isBad`: something can't be shown, or not all of it.
  const iconsHtml = (icons, isBad = false) => icons.map(iconHtml).join("") + (icons.length && (isBad || icons.some((icon) => icon.isBad)) ? '<i class="fas fa-exclamation-triangle is-warning" aria-hidden="true"></i>' : "");
  const titleOf = (all) => all.map(({ object, isOn }) => (isOn ? t("{name}: on", { name: object.name }) : t("{name}: off", { name: object.name }))).join("\n");

  let revision = 0; // of what is on, and what is known of the objects

  class PaneIcons {
    constructor(controller) {
      this.c = controller;
      this.el = controller.$root.find(".hud-objects")[0] || null;
      this._key = null;
      this._html = "";
      this._all = [];
    }

    namesOf(kind) {
      return this._all.filter(({ object }) => object.kind === kind).map(({ object }) => object.name);
    }

    // Asked with every change of the view: nothing is done while it is the same image with the same things on.
    render() {
      if (!this.el || this.c.destroyed) return;
      const { c } = this;
      const { mprController: mpr, tileMode: tiles } = c;
      const fused = c.studyEntry && c.selectedSeries ? overlayOn(c) : null;
      const at = c.studyEntry && c.selectedSeries ? [
        revision, c.studyEntry.studyInstanceUID, c.selectedSeries.seriesInstanceUID, c.seriesIndex, !!c.selectedSeries.isKosReference, c.activeContainerInstanceIndex, c.selectedSeriesImageIndex,
        c.selectedFrameIndex, !!(mpr && mpr.active), fused ? fused.seriesInfo.seriesInstanceUID : "", tiles && tiles.active ? tiles.grid : "", c.isImageSelectionActive(), !!(c.slideViewport && c.slideViewport.active), (c.activePresentationStateSops || []).join(),
      ].join("|") : "";
      const { seriesList = null, metadata = null } = c.studyEntry || {};
      if (this._key === at && this._list === seriesList && this._metadata === metadata) return;
      const all = at ? onPane(c) : [];
      this._all = all;
      // The pane has no size yet, or its image isn't known: asked again the next time.
      const isKnown = !!at && shownIn(c).length > 0;
      Object.assign(this, { _key: isKnown || !at ? at : null, _list: seriesList, _metadata: metadata });
      const html = iconsHtml(iconsOf(all), c.presentationStateNotes().isPartial);
      const title = titleOf(all);
      if (html === this._html && title === this.el.title) return;
      this._html = html;
      this.el.innerHTML = html;
      this.el.title = title;
      this.el.classList.toggle("hidden", !html);
      this.el.setAttribute("aria-label", t("On this image: {names}", { names: title.replaceAll("\n", ", ") }));
      changed({ isNew: false });
    }

    destroy() {
      if (this.el) this.el.replaceChildren();
      this.el = null;
      changed();
    }
  }

  /** The icons on the thumbnails of `$grid`, a study's. */
  function paintThumbs(entry, grid) {
    for (const item of grid.children) {
      const series = entry.seriesList[Number(item.dataset.index)];
      const media = item.querySelector(".series-thumb-media");
      if (!series || !media) continue;
      const all = onSeries(entry, series);
      const html = iconsHtml(iconsOf(all));
      let el = media.querySelector(".thumb-objects");
      if (!html) {
        if (el) el.remove();
        continue;
      }
      if (!el) {
        el = item.ownerDocument.createElement("div");
        el.className = "thumb-objects";
        media.appendChild(el);
      }
      if (el.dvHtml === html && el.title === titleOf(all)) continue;
      el.dvHtml = html;
      el.innerHTML = html;
      el.title = titleOf(all);
    }
  }

  // ---- who is told ----

  const listeners = new Set();
  let telling = null;
  function changed({ isNew = true } = {}) {
    if (isNew) revision++;
    if (telling) return;
    telling = setTimeout(tell, 0);
  }
  function tell() {
    clearTimeout(telling);
    telling = null;
    DV.eachPane(panes(), "the icons of what is on an image", (controller) => controller.objectIcons && controller.objectIcons.render());
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (error) {
        console.error("[viewer] a listener of the study's objects failed", error);
      }
    }
  }
  const on = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  /** The viewer closes. */
  function close() {
    clearTimeout(telling);
    telling = null;
    listeners.clear();
  }

  if (DV.studyViews) {
    DV.studyViews.register({
      name: "the icons of what is on an image",
      shows: [".hud-objects"], // those on the thumbnails are in the series panel
      replaced: ({ studyStore, studyUid, sops }) => {
        const entry = studyStore && studyStore.getEntry(studyUid);
        if (entry) outdated.set(entry, new Set([...(outdated.get(entry) || []), ...sops]));
        revision++;
        tell();
      },
      reread: ({ entry, metadata, studyUid }) => {
        const left = metadata && entry ? [...(outdated.get(entry) || [])].filter((sop) => !!DV.studyArrival && DV.studyArrival.isBehind(studyUid, sop)) : null;
        if (left) failing.set(entry, new Set([...(failing.get(entry) || []), ...(outdated.get(entry) || [])].filter((sop) => hasFailed(entry, sop))));
        if (left && left.length) outdated.set(entry, new Set(left));
        else if (left) outdated.delete(entry);
        revision++;
        tell();
      },
    });
  }

  /** Follows a store of segmentations or maps. It tells of every stroke too, which changes nothing here. */
  function follow(store) {
    let was = "";
    store.on(() => {
      const now = store.all().map(({ id, state, visible, title, problem, isPartial }) => [id, state, visible, title, problem, isPartial].join()).join("|");
      if (now === was) return;
      was = now;
      changed();
    });
  }

  DV.studyObjects = { list, onPane, onSeries, statusOf, isShown, isShownIn: isOnIn, setShown, isTogether, isShownItself, setAllShown, menuState, perform, PaneIcons, paintThumbs, follow, changed, on, close };
  if (typeof module !== "undefined" && module.exports) module.exports = DV.studyObjects;
})((globalThis.DV = globalThis.DV || {}));
