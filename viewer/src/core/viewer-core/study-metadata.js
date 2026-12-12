// viewer-core: the source of truth (spec section 10), first ported from the generated ES module copy (see PORTED_FROM.md).
// A host's server may load it back.

const module = { exports: {} };
const require = (name) => {
  throw new Error(`viewer-core: ${name} is not available in the browser copy`);
};

(function (module, exports, require) {
// viewer-core: the study metadata shape render-server answers studies.metadata with, built from flat-JSON
// rows (one per instance), and the instance predicates over it. Isomorphic and pure: no Node built-ins, no environment
// variables, no dcmnorm; it requires only its viewer-core siblings. It is the
// viewer's own (src/core/viewer-core/), an ES module wrapping a CommonJS body so a Node server can share it.

function buildStudyMetadata(studyUid, rows) {
  const normalizedRows = rows.map((row) => ({
    filePath: row.filePath,
    metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? row.metadata
      : {},
  }));

  const seriesMap = new Map();
  for (const row of normalizedRows) {
    const seriesUid = String(row.metadata.SeriesInstanceUID || "UNKNOWN_SERIES");
    if (!seriesMap.has(seriesUid)) {
      seriesMap.set(seriesUid, []);
    }
    seriesMap.get(seriesUid).push(row);
  }

  const series = [...seriesMap.entries()]
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([seriesUid, entries]) => {
      const representative = entries[0]?.metadata || {};

      const instances = entries.map((entry) => {
        return {
          ...entry.metadata,
          SOPInstanceUID: entry.metadata.SOPInstanceUID || null,
          SOPClassUID: entry.metadata.SOPClassUID || null,
          Rows: entry.metadata.Rows,
          Columns: entry.metadata.Columns,
          EncapsulatedDocument:
            entry.metadata.EncapsulatedDocument != null
              ? entry.metadata.EncapsulatedDocument
              : undefined,
          filePath: entry.filePath,
        };
      });

      return {
        ...representative,
        SeriesInstanceUID: seriesUid,
        instances,
      };
    });

  const studyMetadata = normalizedRows[0]?.metadata || {};

  return {
    StudyInstanceUID: studyUid,
    ...studyMetadata,
    series,
  };
}

function indexInstancesBySop(studyMetadata) {
  const bySop = new Map();
  for (const series of studyMetadata.series || []) {
    for (const instance of series.instances || []) {
      const sop = instance.SOPInstanceUID;
      if (sop) {
        bySop.set(String(sop), {
          studyUid: studyMetadata.StudyInstanceUID,
          seriesUid: series.SeriesInstanceUID,
          sopInstanceUID: String(sop),
          filePath: instance.filePath,
          metadata: instance,
        });
      }
    }
  }
  return bySop;
}

function normalizeUid(value) {
  return String(value || "").trim();
}

function getInstanceSopClassUid(instance) {
  return normalizeUid(instance?.metadata?.SOPClassUID);
}

function isPdfInstance(instance) {
  const sopClassUid = getInstanceSopClassUid(instance);
  if (sopClassUid === "1.2.840.10008.5.1.4.1.1.104.1") {
    return true;
  }
  const encapsulated = instance?.metadata?.EncapsulatedDocument;
  return !!(encapsulated && typeof encapsulated === "object");
}

function isRenderableImageInstance(instance) {
  const rows = Number(instance?.metadata?.Rows);
  const cols = Number(instance?.metadata?.Columns);
  return Number.isFinite(rows) && rows > 0 && Number.isFinite(cols) && cols > 0;
}

module.exports = {
  buildStudyMetadata,
  indexInstancesBySop,
  normalizeUid,
  getInstanceSopClassUid,
  isPdfInstance,
  isRenderableImageInstance,
};
})(module, module.exports, require);

export default module.exports;
export const { buildStudyMetadata, indexInstancesBySop, normalizeUid, getInstanceSopClassUid, isPdfInstance, isRenderableImageInstance } = module.exports;
