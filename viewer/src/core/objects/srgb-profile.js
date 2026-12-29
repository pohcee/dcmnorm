// An ICC profile of sRGB as DICOM wants one in an object about colour images (PS3.3 C.11.15): of the class Input Device
// ("scnr"), from RGB to XYZ. Version 2.4, a matrix and one tone curve for the three colours (IEC 61966-2-1).

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const s15 = (v) => Math.round(v * 65536);

function tag(type, size, fill) {
  const bytes = new Uint8Array(8 + size);
  bytes.set(ascii(type));
  fill(new DataView(bytes.buffer), bytes);
  return bytes;
}
const xyz = (...values) => tag("XYZ ", 12, (view) => values.forEach((v, i) => view.setInt32(8 + 4 * i, s15(v))));
const text = (value) => tag("text", value.length + 1, (view, bytes) => bytes.set(ascii(value), 8));
// textDescriptionType: the ASCII text, then an empty Unicode and an empty Macintosh one.
const description = (value) =>
  tag("desc", 4 + value.length + 1 + 78, (view, bytes) => {
    view.setUint32(8, value.length + 1);
    bytes.set(ascii(value), 12);
  });
const CURVE_POINTS = 1024;
const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const curve = () =>
  tag("curv", 4 + 2 * CURVE_POINTS, (view) => {
    view.setUint32(8, CURVE_POINTS);
    for (let i = 0; i < CURVE_POINTS; i += 1) view.setUint16(12 + 2 * i, Math.round(toLinear(i / (CURVE_POINTS - 1)) * 65535));
  });

function build() {
  const tone = curve();
  // The primaries and the white, adapted to D50, the white of the profile connection space.
  const tags = [
    ["desc", description("sRGB IEC61966-2.1")],
    ["cprt", text("No copyright, use freely")],
    ["wtpt", xyz(0.9642, 1, 0.8249)],
    ["rXYZ", xyz(0.43607, 0.22249, 0.01392)],
    ["gXYZ", xyz(0.38515, 0.71687, 0.09708)],
    ["bXYZ", xyz(0.14307, 0.06061, 0.7141)],
    ["rTRC", tone],
    ["gTRC", tone],
    ["bTRC", tone],
  ];
  const padded = (n) => (n + 3) & ~3;
  let end = 128 + 4 + 12 * tags.length;
  const places = new Map(); // tag data -> its offset: the three colours share a curve
  for (const [, data] of tags) {
    if (places.has(data)) continue;
    places.set(data, end);
    end = padded(end + data.length);
  }
  const bytes = new Uint8Array(end);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, end);
  view.setUint32(8, 0x02400000);
  bytes.set(ascii("scnrRGB XYZ "), 12);
  [2000, 1, 1, 0, 0, 0].forEach((v, i) => view.setUint16(24 + 2 * i, v));
  bytes.set(ascii("acsp"), 36);
  [0.9642, 1, 0.8249].forEach((v, i) => view.setInt32(68 + 4 * i, s15(v))); // the illuminant, D50; the intent (64) is perceptual, 0
  view.setUint32(128, tags.length);
  tags.forEach(([name, data], i) => {
    bytes.set(ascii(name), 132 + 12 * i);
    view.setUint32(136 + 12 * i, places.get(data));
    view.setUint32(140 + 12 * i, data.length);
    bytes.set(data, places.get(data));
  });
  return bytes;
}

let profile = null;
/** The profile's bytes; always the same ones. */
export function srgbInputProfile() {
  if (!profile) profile = build();
  return profile;
}
