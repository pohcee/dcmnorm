/**
 * DVSlideTrayModel - the pure part of the slide tray (UMD, no DOM; docs/viewer.md "Whole slide images"): which series of
 * a study are slides, in what order, what each one is called, and which to load ahead of the one shown.
 *
 *   traySlides(seriesList)            -> [{ seriesIndex, series }]: the series that open as a slide (a slide with levels;
 *                                        a series of only a LABEL / OVERVIEW is none), in the study's series order
 *   positionOf(slides, seriesIndex)   -> its place in the tray, or -1
 *   stepSlide(slides, seriesIndex, delta) -> the series index `delta` slides on (no wrap), or null
 *   aheadOf(slides, seriesIndex, count = AHEAD_SLIDES) -> the series of the next `count` slides after it, in tray order
 *   slideLabel(metadata, { seriesDescription, number })
 *       -> { text, title, specimen, stain, container }: what the tray and the HUD call a slide, from its base level's
 *          metadata (keyword-keyed DICOM JSON, a sequence an array of items):
 *          specimen   Specimen Description Sequence (0040,0560) items: Specimen Short Description (0040,0600), else
 *                     Specimen Identifier (0040,0551), joined with ", "
 *          stain      the substances of their Specimen Preparation Sequence (0040,0610) > Specimen Preparation Step
 *                     Content Item Sequence (0040,0612) items named "Using substance" (SCT 424361007, SRT G-C350): the
 *                     Concept Code Sequence's Code Meaning, else the Text Value; hematoxylin with eosin is "H&E",
 *                     anything else joined with " + "
 *          container  Container Identifier (0040,0512)
 *          text       specimen and stain (" · "), else the container, else the series description, else "Slide N"
 *          title      every one of those that is there, one per line
 *
 * Nothing here reads a LABEL or OVERVIEW image: the tray's pictures are the series' thumbnails (never the label).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideTrayModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // Slides loaded ahead of the one shown (the next ones in tray order).
  const AHEAD_SLIDES = 1;
  const USING_SUBSTANCE = new Set(["SCT|424361007", "SRT|G-C350"]);

  // A DICOM value as text: the first non-blank of a multi-valued one, a person name's Alphabetic, trimmed.
  function text(value) {
    if (value == null) return "";
    if (Array.isArray(value)) {
      for (const v of value) {
        const s = text(v);
        if (s) return s;
      }
      return "";
    }
    if (typeof value === "object") return text(value.Alphabetic != null ? value.Alphabetic : value.Value);
    return String(value).trim();
  }

  function items(raw) {
    if (Array.isArray(raw)) return raw.filter((o) => o && typeof o === "object" && !Array.isArray(o));
    if (raw && typeof raw === "object") return [raw];
    return [];
  }

  const uniquePush = (list, value) => {
    if (value && !list.some((v) => v.toLowerCase() === value.toLowerCase())) list.push(value);
  };

  function isUsingSubstance(item) {
    const name = items(item.ConceptNameCodeSequence)[0];
    if (!name) return false;
    const key = `${text(name.CodingSchemeDesignator).toUpperCase()}|${text(name.CodeValue)}`;
    return USING_SUBSTANCE.has(key) || /^using substance$/i.test(text(name.CodeMeaning));
  }

  // The substances a specimen was prepared with, in the order of its steps.
  function substancesOf(specimen, out) {
    for (const step of items(specimen.SpecimenPreparationSequence)) {
      for (const item of items(step.SpecimenPreparationStepContentItemSequence)) {
        if (!isUsingSubstance(item)) continue;
        const code = items(item.ConceptCodeSequence)[0];
        uniquePush(out, (code && text(code.CodeMeaning)) || text(item.TextValue));
      }
    }
    return out;
  }

  // Hematoxylin and eosin together, and nothing else, is H&E; any other set is its names.
  function stainText(substances) {
    if (!substances.length) return "";
    const hematoxylin = substances.filter((s) => /h(a)?ematoxylin/i.test(s));
    const eosin = substances.filter((s) => /eosin/i.test(s));
    if (hematoxylin.length && eosin.length && hematoxylin.length + eosin.length === substances.length) return "H&E";
    return substances.join(" + ");
  }

  function slideLabel(metadata, { seriesDescription = "", number = 1 } = {}) {
    const md = metadata && typeof metadata === "object" ? metadata : {};
    const specimens = items(md.SpecimenDescriptionSequence);
    const names = [];
    const substances = [];
    for (const specimen of specimens) {
      uniquePush(names, text(specimen.SpecimenShortDescription) || text(specimen.SpecimenIdentifier));
      substancesOf(specimen, substances);
    }
    const specimen = names.join(", ");
    const stain = stainText(substances);
    const container = text(md.ContainerIdentifier);
    const description = text(seriesDescription);
    const own = [specimen, stain].filter(Boolean).join(" · ");
    const label = own || container || description || t("Slide {number}", { number });
    const title = [
      specimen && t("Specimen: {value}", { value: specimen }),
      stain && t("Stain: {value}", { value: substances.length > 1 && stain === "H&E" ? `${stain} (${substances.join(", ")})` : stain }),
      container && t("Slide ID: {value}", { value: container }),
      description && description !== label && description,
    ].filter(Boolean);
    return { text: label, title: title.length ? [label, ...title.filter((line) => line !== label)].join("\n") : label, specimen, stain, container };
  }

  function traySlides(seriesList) {
    const out = [];
    (Array.isArray(seriesList) ? seriesList : []).forEach((series, seriesIndex) => {
      const slide = series && series.slide;
      if (slide && Array.isArray(slide.levels) && slide.levels.length) out.push({ seriesIndex, series });
    });
    return out;
  }

  function positionOf(slides, seriesIndex) {
    return (slides || []).findIndex((s) => s.seriesIndex === seriesIndex);
  }

  function stepSlide(slides, seriesIndex, delta) {
    const at = positionOf(slides, seriesIndex);
    if (at < 0) return null;
    const next = at + (Number(delta) || 0);
    return next >= 0 && next < slides.length && next !== at ? slides[next].seriesIndex : null;
  }

  function aheadOf(slides, seriesIndex, count = AHEAD_SLIDES) {
    const at = positionOf(slides, seriesIndex);
    if (at < 0) return [];
    return slides.slice(at + 1, at + 1 + Math.max(0, count)).map((s) => s.series);
  }

  return Object.freeze({ AHEAD_SLIDES, traySlides, positionOf, stepSlide, aheadOf, slideLabel, stainText });
});
