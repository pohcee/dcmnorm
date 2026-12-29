// Reading values of the flat metadata: a number, a text, how many frames an image record has.

export function parseDicomNumeric(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return parseDicomNumeric(value[0]);
  }
  if (value != null && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "Value")) {
      return parseDicomNumeric(value.Value);
    }
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export function dicomText(value) {
  if (Array.isArray(value)) return value.length > 0 ? dicomText(value[0]) : "";
  if (value != null && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "Alphabetic")) return dicomText(value.Alphabetic);
    if (Object.prototype.hasOwnProperty.call(value, "Value")) return dicomText(value.Value);
    return "";
  }
  return value == null ? "" : String(value).trim();
}

export function getFrameCountForInstance(instanceInfo) {
  const count = Math.floor(parseDicomNumeric(instanceInfo && instanceInfo.numberOfFrames));
  if (!Number.isFinite(count) || count <= 1) return 1;
  return count;
}
