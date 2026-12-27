// The made-up tissue slide: two sizes of one picture in tiles, the tissue and the tumor in it as a tiled segmentation, and every
// nucleus of the tumor as an annotation with its area. No tissue was cut. The same comes out each time.
import { ROOT, dice, element as el, file } from "./write.js";

const COLUMNS = 3072;
const ROWS = 2304;
const TILE = 256;
const SMALL = 4; // times smaller: the level of the segmentation
const MM = 0.0005; // a pixel
const STUDY = `${ROOT}.3`;
const IMAGES = `${STUDY}.1`;
const FRAME = `${STUDY}.2`;
const DATE = "20261226";
const CORNER = [12, 40]; // mm on the glass
const ALONG = [0, -1, 0, -1, 0, 0];
const TUMOR = [1290, 1120, 620, 520];

// Waves for what has no straight edge, from -1 to 1.
const wave = (x, y) => (Math.sin(x / 170 + Math.sin(y / 210)) + Math.sin(y / 130 + Math.sin(x / 260) * 1.7) + Math.sin((x + y) / 90)) / 3;
const isTissue = (x, y) => Math.hypot((x - 1530) / 1380, (y - 1150) / 1010) + 0.09 * wave(x, y) < 1;
const isTumor = (x, y) => isTissue(x, y) && Math.hypot((x - TUMOR[0]) / TUMOR[2], (y - TUMOR[1]) / TUMOR[3]) + 0.13 * wave(x * 1.4 + 300, y * 1.4) < 1;

function picture() {
  const random = dice(3);
  const rgb = new Uint8Array(COLUMNS * ROWS * 3);
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLUMNS; x += 1) {
      const grain = (random() - 0.5) * 9;
      let color = [243, 241, 243];
      if (isTissue(x, y)) {
        const fiber = Math.sin(x / 13 + 5 * wave(x, y)) * Math.sin(y / 31 + 4 * wave(y, x)) * 13;
        color = isTumor(x, y) ? [214 + fiber / 2, 158 + fiber / 2, 198 + fiber / 2] : [234 + fiber / 2, 178 + fiber, 203 + fiber];
      }
      for (let c = 0; c < 3; c += 1) rgb[(y * COLUMNS + x) * 3 + c] = Math.max(0, Math.min(255, color[c] + grain));
    }
  }
  // Nuclei: many large dark ones in the tumor, few small ones elsewhere.
  const nuclei = [];
  for (let gy = 14; gy < ROWS - 14; gy += 28) {
    for (let gx = 14; gx < COLUMNS - 14; gx += 28) {
      const [x, y] = [gx + (random() - 0.5) * 12, gy + (random() - 0.5) * 12];
      const [chance, angle, wide, thin] = [random(), random() * Math.PI, random(), random()];
      const isOfTumor = isTumor(x, y);
      if (!isTissue(x, y) || chance > (isOfTumor ? 0.86 : 0.2)) continue;
      const [a, b] = isOfTumor ? [7.5 + wide * 4, 6 + thin * 3] : [5 + wide * 4, 3 + thin * 1.5];
      const nucleus = { x, y, a, b, cos: Math.cos(angle), sin: Math.sin(angle) };
      if (isOfTumor) nuclei.push(nucleus);
      const tone = random() * 24;
      for (let py = Math.floor(y - a - 1); py <= y + a + 1; py += 1) {
        for (let px = Math.floor(x - a - 1); px <= x + a + 1; px += 1) {
          if (px < 0 || py < 0 || px >= COLUMNS || py >= ROWS) continue;
          const [dx, dy] = [px + 0.5 - x, py + 0.5 - y];
          const far = Math.hypot((dx * nucleus.cos + dy * nucleus.sin) / a, (dy * nucleus.cos - dx * nucleus.sin) / b);
          const filled = Math.min(1, Math.max(0, (1 - far) * b + 0.5));
          if (!filled) continue;
          const at = (py * COLUMNS + px) * 3;
          const edge = far > 0.75 ? -14 : 0;
          [92 + tone + edge, 62 + tone + edge, 138 + tone + edge].forEach((v, c) => (rgb[at + c] += (v - rgb[at + c]) * filled));
        }
      }
    }
  }
  return { rgb, nuclei };
}

// The mean of each square of SMALL x SMALL pixels.
function smaller(rgb) {
  const [columns, rows] = [COLUMNS / SMALL, ROWS / SMALL];
  const out = new Uint8Array(columns * rows * 3);
  for (let y = 0; y < rows; y += 1) for (let x = 0; x < columns; x += 1) for (let c = 0; c < 3; c += 1) {
    let sum = 0;
    for (let dy = 0; dy < SMALL; dy += 1) for (let dx = 0; dx < SMALL; dx += 1) sum += rgb[((y * SMALL + dy) * COLUMNS + x * SMALL + dx) * 3 + c];
    out[(y * columns + x) * 3 + c] = sum / SMALL ** 2;
  }
  return out;
}

// The picture tile by tile: each frame is a tile, white beyond the edge.
function tiled(pixels, columns, rows, samples) {
  const frames = [];
  for (let ty = 0; ty < rows; ty += TILE) for (let tx = 0; tx < columns; tx += TILE) {
    const data = new Uint8Array(TILE * TILE * samples).fill(samples === 3 ? 255 : 0);
    const wide = Math.min(TILE, columns - tx) * samples;
    for (let y = 0; y < Math.min(TILE, rows - ty); y += 1) {
      const from = ((ty + y) * columns + tx) * samples;
      data.set(pixels.subarray(from, from + wide), y * TILE * samples);
    }
    frames.push({ column: tx, row: ty, data });
  }
  return frames;
}
function joined(frames) {
  const out = new Uint8Array(frames.length * frames[0].data.length);
  frames.forEach((frame, i) => out.set(frame.data, i * frame.data.length));
  return out;
}

const coded = (value, scheme, meaning) => [el(0x00080100, "SH", value), el(0x00080102, "SH", scheme), el(0x00080104, "LO", meaning)];

// The place on the glass of the middle of a level's first pixel, which is `times` a pixel of the largest.
const origin = (times) => [0, 1].map((i) => CORNER[i] + 0.5 * times * MM * (ALONG[i] + ALONG[3 + i]));

function level(wasm, number, pixels, times) {
  const [columns, rows] = [COLUMNS / times, ROWS / times];
  const frames = tiled(pixels, columns, rows, 3);
  const [x, y] = origin(times);
  const spacing = String(MM * times);
  return file(wasm, `SLIDE/${number}.dcm`, [
    el(0x00080008, "CS", number === 1 ? ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"] : ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"]),
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.77.1.6"), el(0x00080018, "UI", `${IMAGES}.${number}`), el(0x00080020, "DA", DATE), el(0x00080023, "DA", DATE), el(0x00080030, "TM", "100000"), el(0x00080033, "TM", "100000"), el(0x00080060, "CS", "SM"),
    el(0x00081030, "LO", "Made-up tissue"), el(0x0008103e, "LO", "Made-up slide"), el(0x00100010, "PN", "DEMO^NOBODY"), el(0x00100020, "LO", "DEMO-1"),
    el(0x0020000d, "UI", STUDY), el(0x0020000e, "UI", IMAGES), el(0x00200011, "IS", "1"), el(0x00200013, "IS", String(number)), el(0x00200052, "UI", FRAME), el(0x00209311, "CS", "TILED_FULL"),
    el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0), el(0x00280008, "IS", String(frames.length)), el(0x00280010, "US", TILE), el(0x00280011, "US", TILE),
    el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0), el(0x00280301, "CS", "NO"), el(0x00282110, "CS", "00"),
    el(0x0008002a, "DT", `${DATE}100000`), el(0x00089206, "CS", "VOLUME"), el(0x00480001, "FL", COLUMNS * MM), el(0x00480002, "FL", ROWS * MM), el(0x00480003, "FL", 1), el(0x00480010, "CS", "NO"), el(0x00480011, "CS", "AUTO"), el(0x00480012, "CS", "NO"),
    el(0x00400512, "LO", "DEMO-SLIDE"), el(0x00400513, "SQ", []), el(0x00400518, "SQ", []), el(0x00400555, "SQ", []),
    el(0x00400560, "SQ", [[el(0x00400551, "LO", "DEMO-SPECIMEN"), el(0x00400554, "UI", `${STUDY}.900`), el(0x00400562, "SQ", []), el(0x00400610, "SQ", [])]]),
    el(0x00480006, "UL", columns), el(0x00480007, "UL", rows), el(0x00480008, "SQ", [[el(0x0040072a, "DS", String(x)), el(0x0040073a, "DS", String(y))]]), el(0x00480102, "DS", ALONG.map(String)),
    el(0x00480105, "SQ", [[
      el(0x00220016, "SQ", [coded("111744", "DCM", "Brightfield illumination")]), el(0x00480106, "SH", "1"), el(0x00480108, "SQ", [coded("414298005", "SCT", "Full Spectrum")]), el(0x00480112, "DS", "20"),
    ]]), el(0x00480302, "UL", 1), el(0x00480303, "UL", 1),
    el(0x52009229, "SQ", [[el(0x00289110, "SQ", [[el(0x00280030, "DS", [spacing, spacing])]])]]), el(0x7fe00010, "OB", joined(frames)),
  ]);
}

const code = (codeValue, codeMeaning, codingSchemeDesignator = "SCT") => ({ codeValue, codingSchemeDesignator, codeMeaning });
const source = (number, times) => ({
  SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: `${IMAGES}.${number}`, StudyInstanceUID: STUDY, SeriesInstanceUID: IMAGES, FrameOfReferenceUID: FRAME, StudyDate: DATE, StudyDescription: "Made-up tissue",
  PatientID: "DEMO-1", PatientName: "DEMO^NOBODY", TotalPixelMatrixColumns: COLUMNS / times, TotalPixelMatrixRows: ROWS / times,
  ContainerIdentifier: "DEMO-SLIDE", IssuerOfTheContainerIdentifierSequence: [], ContainerTypeCodeSequence: [],
  SpecimenDescriptionSequence: [{ SpecimenIdentifier: "DEMO-SPECIMEN", SpecimenUID: `${STUDY}.900`, IssuerOfTheSpecimenIdentifierSequence: [], SpecimenPreparationSequence: [] }],
});
const stamp = { studyInstanceUid: STUDY, contentCreator: "DEMO^NOBODY", contentDate: DATE, contentTime: "110000" };

function areas(wasm) {
  const [columns, rows] = [COLUMNS / SMALL, ROWS / SMALL];
  const kinds = [isTumor, (x, y) => isTissue(x, y) && !isTumor(x, y)];
  const frames = kinds.flatMap((has, i) => {
    const mask = new Uint8Array(columns * rows);
    for (let y = 0; y < rows; y += 1) for (let x = 0; x < columns; x += 1) mask[y * columns + x] = has((x + 0.5) * SMALL, (y + 0.5) * SMALL) ? 1 : 0;
    return tiled(mask, columns, rows, 1).filter((frame) => frame.data.includes(1)).map((frame) => ({ ...frame, segment: i + 1 }));
  });
  return wasm.writeSegmentation({
    ...stamp, type: "binary", layout: "slide", rows: TILE, columns: TILE, seriesInstanceUid: `${STUDY}.3`, sopInstanceUid: `${STUDY}.3.1`, seriesNumber: 2, seriesDescription: "Areas", contentLabel: "AREAS",
    segments: [
      { number: 1, label: "Tumor", color: "#ff5a36", category: code("49755003", "Morphologically Abnormal Structure"), type: code("108369006", "Neoplasm") },
      { number: 2, label: "Stroma", color: "#3fa7ff", category: code("85756007", "Tissue"), type: code("21793004", "Connective tissue") },
    ],
    planes: [{ zOffset: 0 }], frameOfReferenceUid: FRAME, pixelSpacing: [MM * SMALL, MM * SMALL], totalPixelMatrix: { columns, rows, origin: origin(SMALL), orientation: ALONG },
    frames: { segment: frames.map((f) => f.segment), plane: frames.map(() => 0), column: frames.map((f) => f.column), row: frames.map((f) => f.row) },
  }, [source(2, SMALL)], joined(frames));
}

function cells(wasm, nuclei) {
  const POINTS = 12;
  const ring = ({ x, y, a, b, cos, sin }) => Array.from({ length: POINTS }, (_, i) => {
    const [along, across] = [a * Math.cos((i * 2 * Math.PI) / POINTS), b * Math.sin((i * 2 * Math.PI) / POINTS)];
    return [x + along * cos - across * sin, y + along * sin + across * cos];
  });
  return wasm.writeAnnotations({
    ...stamp, seriesInstanceUid: `${STUDY}.4`, sopInstanceUid: `${STUDY}.4.1`, seriesNumber: 3, seriesDescription: "Nuclei", contentLabel: "NUCLEI",
    groups: [{
      label: "Nuclei", graphicType: "POLYGON", shapes: nuclei.length, color: "#ffe14d", algorithmType: "AUTOMATIC", algorithmName: "Made-up finder", algorithmVersion: "1", type: code("84640000", "Nucleus"),
      measurements: [{ type: code("42798000", "Area"), unit: code("um2", "square micrometer", "UCUM"), values: nuclei.map(({ a, b }) => Math.PI * a * b * (MM * 1000) ** 2), shapes: null }],
    }],
  }, [source(1, 1)], Float32Array.from(nuclei.flatMap((n) => ring(n).flat())), Uint32Array.from({ length: nuclei.length + 1 }, (_, i) => i * POINTS));
}

/** -> [{name, bytes}] */
export function makeSlide(wasm) {
  const { rgb, nuclei } = picture();
  return [level(wasm, 1, rgb, 1), level(wasm, 2, smaller(rgb), SMALL), { name: "areas.dcm", bytes: areas(wasm) }, { name: "nuclei.dcm", bytes: cells(wasm, nuclei) }];
}
