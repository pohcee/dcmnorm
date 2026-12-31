// Single frames of the Imaging Data Commons' slides, from its DICOMweb service, which needs no account. Its slides' files have no offset table, so a tile can't be
// found in a bucket without reading through all that is before it. The service gives each user so many bytes a day (HTTP 429 after that): nothing else is asked of it.
import { ServiceError, request } from "../requests.js";
import { partsOf } from "../multipart.js";

export const DICOMWEB = "https://proxy.imaging.datacommons.cancer.gov/current/viewer-only-no-downloads-see-tinyurl-dot-com-slash-3j3d9jyp/dicomWeb";
// Without quotation marks the browser sends no request of its own before each of these.
const ACCEPT = "multipart/related; type=application/octet-stream; transfer-syntax=*";
const TOGETHER = 10; // frames in one request
const GATHER_MS = 4; // tiles of one view are asked for one after the other
const RETRY_MS = Object.freeze([500, 2000, 5000]);
const LIMIT = 429;

/**
 * url: the service, up to "/studies". onLimit(): the day's bytes are used up; from then on every call is refused at once.
 * -> frames(study, series, sop, indexes (from 0), signal) -> Promise<{transferSyntax, frames: [Uint8Array]}>
 */
export function frameService({ url, retryMs = RETRY_MS, onLimit = () => {} }) {
  const waiting = new Map(); // the instance's address -> [{index, signal, resolve, reject}] that are gathered
  let refusal = null; // why nothing is asked any more
  let isKnown = false; // it has answered before

  async function send(address, all) {
    const wanted = all.filter(({ signal }) => !signal.aborted);
    if (!wanted.length) return;
    // Ended when nobody waits for any of them.
    const stop = new AbortController();
    const look = () => wanted.every(({ signal }) => signal.aborted) && stop.abort(wanted[0].signal.reason);
    for (const { signal } of wanted) signal.addEventListener("abort", look, { once: true });
    const indexes = [...new Set(wanted.map(({ index }) => index))].sort((a, b) => a - b);
    try {
      if (refusal) throw refusal;
      const parts = await request(`${address}/frames/${indexes.map((k) => k + 1).join(",")}`, {
        signal: stop.signal, retryMs, final: [LIMIT], headers: { Accept: ACCEPT },
        read: async (response) => partsOf(new Uint8Array(await response.arrayBuffer()), response.headers.get("content-type") || ""),
      });
      if (parts.length !== indexes.length) throw new ServiceError(`${parts.length} of ${indexes.length} frames came`);
      isKnown = true;
      for (const { index, resolve } of wanted) resolve(parts[indexes.indexOf(index)]);
    } catch (error) {
      if (!stop.signal.aborted && !refusal && (error.status === LIMIT || (!isKnown && !error.status))) {
        refusal = error; // used up, or not to be reached from this page
        if (error.status === LIMIT) onLimit();
      }
      for (const { reject } of wanted) reject(error);
    } finally {
      for (const { signal } of wanted) signal.removeEventListener("abort", look);
    }
  }

  function gather(address, index, signal) {
    return new Promise((resolve, reject) => {
      const given = () => reject(signal.reason);
      // The signal may be the study's own: nothing of a tile stays with it.
      const done = (settle) => (value) => {
        signal.removeEventListener("abort", given);
        settle(value);
      };
      const one = { index, signal, resolve: done(resolve), reject: done(reject) };
      signal.addEventListener("abort", given, { once: true });
      const others = waiting.get(address);
      if (others) others.push(one);
      else waiting.set(address, [one]);
      const go = () => {
        const all = waiting.get(address);
        waiting.delete(address);
        send(address, all);
      };
      if (!others) setTimeout(() => waiting.has(address) && go(), GATHER_MS);
      else if (others.length >= TOGETHER) go();
    });
  }

  return async function frames(study, series, sop, indexes, signal) {
    signal.throwIfAborted();
    if (refusal) throw refusal;
    const address = `${url}/studies/${study}/series/${series}/instances/${sop}`;
    const parts = await Promise.all(indexes.map((index) => gather(address, index, signal)));
    const syntaxes = new Set(parts.map(({ type }) => (/transfer-syntax=\s*"?([\d.]+)/i.exec(type) || [])[1]));
    if (syntaxes.size !== 1) throw new ServiceError("the frames are in different transfer syntaxes");
    return { transferSyntax: [...syntaxes][0], frames: parts.map(({ bytes }) => bytes) };
  };
}
