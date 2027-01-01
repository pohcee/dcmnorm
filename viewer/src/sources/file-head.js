// What the first bytes of a DICOM file say of it, without the rest: which object it is, and its header where it ends before them.
const META = ["00020002", "00020003", "00020010"];
const BINARY_MAX = 1024; // characters of a binary value in base64; a longer one is left out ({vr} alone, contract 3.3)

const LENGTH = Symbol("length");

const valueOf = (dicom, tag) => (dicom[tag] && Array.isArray(dicom[tag].Value) ? dicom[tag].Value[0] : undefined);

// Without the file's own group and Pixel Data.
function cleaned(dicom) {
  const out = {};
  for (const [tag, element] of Object.entries(dicom)) {
    if (tag.startsWith("0002") || tag.startsWith("7FE0")) continue;
    const isLeftOut = element.BulkDataURI !== undefined || (typeof element.InlineBinary === "string" && element.InlineBinary.length > BINARY_MAX);
    out[tag] = isLeftOut ? { vr: element.vr } : element;
  }
  return out;
}

const jsonOf = (wasm, bytes) => JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));

function headerOf(wasm, bytes, isWhole) {
  try {
    if (isWhole) return jsonOf(wasm, bytes);
    const { header } = wasm.indexFrames(bytes, { availableBytes: bytes.length });
    return header && header.length ? Object.assign(jsonOf(wasm, header), { [LENGTH]: header.length }) : null;
  } catch {
    return null; // it goes on after these bytes, or is of a kind that can't be read in part
  }
}

/** wasm: dcmnorm-wasm. -> {sop, sopClass, transferSyntax, dicom: DICOM JSON or null: these bytes don't have all of it, length: of the
 * header in bytes, where it ends before the last of them}. Throws for what is no DICOM file. */
export function readHead(wasm, bytes, isWhole) {
  const meta = JSON.parse(wasm.readTags(bytes, META));
  const text = (tag) => {
    const value = meta[tag];
    return String((value && value.Value ? value.Value[0] : Array.isArray(value) ? value[0] : value) || "").replace(/\0+$/, "").trim();
  };
  const [sopClass, sop, transferSyntax] = META.map(text);
  if (!sop) throw new Error("it doesn't say which object it is");
  const all = headerOf(wasm, bytes, isWhole);
  // One without its own UID isn't the whole header (a compact one of a file without Pixel Data).
  const dicom = all && valueOf(all, "00080018") ? cleaned(all) : null;
  return { sop, sopClass, transferSyntax, dicom, length: dicom ? all[LENGTH] : undefined };
}
