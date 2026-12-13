// cleanDicom: the one part of the storage-v2 header format (header-format.js, see PORTED_FROM.md) the import engine uses (dicom.js
// lineDicom). Inlined here so the viewer carries none of storage-v2 (spec section 10).
//
// Returns {dicom, omitted}: a copy without `Keyword` and `VM` at any level, where an `InlineBinary` over 1 KB (decoded size,
// estimated from its length) is gone and its attribute is just {vr}. `omitted` lists those attributes' tag paths, such as
// `7FE00010` or `00400275[0].00420011`: tags and item indexes, never a value. Cleaning a clean dataset changes nothing and
// omits nothing.

const DROPPED_FIELDS = new Set(["Keyword", "VM"]);
const MAX_INLINE_BINARY_BYTES = 1024;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function inlineBinaryBytes(value) {
  const text = Array.isArray(value) ? value.join("") : String(value);
  return Math.floor((text.length * 3) / 4);
}

function cleanAttribute(attribute, path, omitted) {
  if (!isPlainObject(attribute)) return attribute;
  if (attribute.InlineBinary !== undefined && inlineBinaryBytes(attribute.InlineBinary) > MAX_INLINE_BINARY_BYTES) {
    omitted.push(path);
    return attribute.vr === undefined ? {} : { vr: attribute.vr };
  }
  const out = {};
  for (const [key, value] of Object.entries(attribute)) {
    if (DROPPED_FIELDS.has(key)) continue;
    // Items of a sequence are datasets; a PN's `Value` objects ({Alphabetic: ...}) are not.
    out[key] =
      key === "Value" && attribute.vr !== "PN" && Array.isArray(value)
        ? value.map((item, i) => (isPlainObject(item) ? cleanDataset(item, `${path}[${i}]`, omitted) : item))
        : value;
  }
  return out;
}

function cleanDataset(dataset, prefix, omitted) {
  const out = {};
  for (const [tag, attribute] of Object.entries(dataset)) {
    if (DROPPED_FIELDS.has(tag)) continue;
    out[tag] = cleanAttribute(attribute, prefix ? `${prefix}.${tag}` : tag, omitted);
  }
  return out;
}

export function cleanDicom(dicom) {
  if (!isPlainObject(dicom)) throw new Error("dicom must be an object");
  const omitted = [];
  return { dicom: cleanDataset(dicom, "", omitted), omitted };
}
