// The demo's images: a made-up body in slices, with round spots (what is to be found) and thin lines (what is not), written as
// DICOM in the page. Nobody was scanned. The same images come out each time.
import init, { datasetWrite } from "../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

const SIZE = 512;
const COUNT = 10;
export const STUDY = "1.2.826.0.1.3680043.10.1512.77.1";
const SERIES = `${STUDY}.1`;

// A random number from 0 to 1 that is the same in each run.
function dice(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const inside = (x, y, [cx, cy, rx, ry]) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
const BODY = [256, 262, 214, 158];
const LUNGS = [[168, 250, 74, 104], [344, 250, 74, 104]];
const SPINE = [256, 352, 26, 28];
const HEART = [276, 268, 52, 58];

function pixels(n) {
  const random = dice(7 + n);
  // In a lung, clear of its edge and of the heart.
  const place = () => {
    for (;;) {
      const lung = LUNGS[random() < 0.5 ? 0 : 1];
      const [angle, far] = [random() * Math.PI * 2, random() * 0.68];
      const [x, y] = [lung[0] + Math.cos(angle) * lung[2] * far, lung[1] + Math.sin(angle) * lung[3] * far];
      if (inside(x, y, HEART) > 2.1) return [x, y];
    }
  };
  // Some slices have none; the faint small ones are vessels seen from the end.
  const spots = Array.from({ length: [2, 0, 1, 3, 1, 0, 2, 1, 2, 1][n] }, () => [...place(), 7 + random() * 9, 40]);
  const faint = Array.from({ length: 2 }, () => [...place(), 4 + random() * 1.5, -330]);
  const lines = Array.from({ length: 6 }, () => {
    const [x, y] = place();
    const angle = random() * Math.PI;
    return [x, y, Math.cos(angle), Math.sin(angle), 18 + random() * 28];
  });
  const px = new Int16Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      let hu = -1000;
      if (inside(x, y, BODY) < 1) hu = inside(x, y, BODY) > 0.88 ? -90 : 45;
      const isLung = LUNGS.some((lung) => inside(x, y, lung) < 1) && inside(x, y, HEART) >= 1;
      if (isLung) {
        hu = -830;
        for (const [lx, ly, dx, dy, long] of lines) {
          const [along, across] = [(x - lx) * dx + (y - ly) * dy, Math.abs((y - ly) * dx - (x - lx) * dy)];
          if (Math.abs(along) < long && across < 1.6) hu = -560;
        }
        for (const [sx, sy, r, value] of [...faint, ...spots]) {
          const far = Math.hypot(x - sx, y - sy);
          if (far < r + 1.5) hu = Math.max(hu, far < r - 1 ? value : -830 + (value + 830) * Math.max(0, (r + 1.5 - far) / 2.5));
        }
      }
      if (inside(x, y, SPINE) < 1) hu = 420;
      px[y * SIZE + x] = hu + (hu === -1000 ? 0 : (random() - 0.5) * 60);
    }
  }
  return new Uint8Array(px.buffer);
}

function slice(n) {
  const el = (tag, vr, value) => ({ tag, vr, value });
  const dataset = [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.2"), el(0x00080018, "UI", `${SERIES}.${n + 1}`), el(0x00080020, "DA", "20261226"),
    el(0x00080060, "CS", "CT"), el(0x00081030, "LO", "Made-up study for labeling"), el(0x0008103e, "LO", "Made-up slices"),
    el(0x00100010, "PN", "DEMO^NOBODY"), el(0x00100020, "LO", "DEMO-1"), el(0x00180050, "DS", "5"),
    el(0x0020000d, "UI", STUDY), el(0x0020000e, "UI", SERIES), el(0x00200011, "IS", "1"), el(0x00200013, "IS", String(n + 1)),
    el(0x00200032, "DS", ["-179.2", "-179.2", String(n * 5)]), el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]),
    el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", SIZE), el(0x00280011, "US", SIZE),
    el(0x00280030, "DS", ["0.7", "0.7"]), el(0x00280100, "US", 16), el(0x00280101, "US", 16), el(0x00280102, "US", 15), el(0x00280103, "US", 1),
    el(0x00280301, "CS", "NO"), // no text is burned into the picture
    el(0x00281050, "DS", "-500"), el(0x00281051, "DS", "1500"), el(0x00281052, "DS", "0"), el(0x00281053, "DS", "1"),
    el(0x7fe00010, "OW", pixels(n)),
  ];
  const bytes = datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {});
  return new File([bytes], `slice-${String(n + 1).padStart(2, "0")}.dcm`);
}

/** The study's files. */
export async function makeImages() {
  await init();
  return Array.from({ length: COUNT }, (_, n) => slice(n));
}
