// A DICOMweb service, as far as opening a study needs it: searches and metadata (DICOM JSON), and whole objects as their Part 10 files.
//
// Errors have a `kind`: "missing" (the service hasn't got it), "refused" (403, 429: the service takes no more requests from here, so nothing else is
// worth asking either) or "failed" (the network, the service itself: tried again before it is told). An abort rejects with the signal's reason.

const RETRY_MS = Object.freeze([500, 2000]);
const ANSWER_MS = 60000; // until an answer begins

export class ServiceError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    if (signal) signal.removeEventListener("abort", stop);
    resolve();
  }, ms);
  if (signal) signal.addEventListener("abort", stop, { once: true });
});

async function once(url, accept, signal, read) {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new ServiceError("failed", "no answer")), ANSWER_MS);
  try {
    const response = await fetch(url, { headers: { Accept: accept }, credentials: "omit", referrerPolicy: "no-referrer", signal: signal ? AbortSignal.any([signal, late.signal]) : late.signal });
    clearTimeout(timer);
    const { status } = response;
    if (status === 403 || status === 429) throw new ServiceError("refused", `HTTP ${status}`, status);
    if (status === 404 || status === 410) throw new ServiceError("missing", `HTTP ${status}`, status);
    if (!response.ok) throw new ServiceError(status >= 500 || status === 408 ? "failed" : "missing", `HTTP ${status}`, status);
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

// `retryMs`: the pauses before it is tried again.
async function get(url, { accept, signal, read, retryMs }) {
  for (let n = 0; ; n += 1) {
    if (signal && signal.aborted) throw signal.reason;
    try {
      return await once(url, accept, signal, read);
    } catch (error) {
      if (signal && signal.aborted) throw signal.reason;
      const told = error instanceof ServiceError ? error : new ServiceError("failed", (error && error.message) || String(error));
      if (told.kind !== "failed" || n >= retryMs.length) throw told;
    }
    await pause(retryMs[n], signal);
  }
}

// An answer that is an error page with the status 200 is none.
async function part10(response) {
  const blob = await response.blob();
  const mark = new TextDecoder().decode(await blob.slice(128, 132).arrayBuffer());
  if (mark !== "DICM") throw new ServiceError("failed", "the answer is not a DICOM file", response.status);
  return blob;
}

export function dicomWeb(root, { retryMs = RETRY_MS } = {}) {
  // 204: nothing was found.
  const json = (path, signal) => get(`${root}${path}`, { accept: "application/dicom+json", signal, retryMs, read: (response) => (response.status === 204 ? [] : response.json()) });
  const at = (study, series) => `/studies/${encodeURIComponent(study)}${series ? `/series/${encodeURIComponent(series)}` : ""}`;
  return {
    /** The study's own row, or null. */
    study: async (study, signal) => (await json(`/studies?StudyInstanceUID=${encodeURIComponent(study)}&includefield=00081030`, signal))[0] || null,
    series: (study, signal) => json(`${at(study)}/series`, signal),
    /** At most `limit` rows from `offset` on: a service gives a part of a long list without saying so. */
    instances: (study, { limit, offset }, signal) => json(`${at(study)}/instances?limit=${limit}&offset=${offset}`, signal),
    /** The headers of a series' objects, as DICOM JSON. */
    metadata: (study, series, signal) => json(`${at(study, series)}/metadata`, signal),
    /** The object's file, as it is stored: a Blob. */
    object: (study, series, sop, signal) => get(`${root}${at(study, series)}/instances/${encodeURIComponent(sop)}`, { accept: "application/dicom; transfer-syntax=*", signal, retryMs, read: part10 }),
  };
}
