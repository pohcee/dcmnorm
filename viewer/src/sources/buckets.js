// Google Cloud Storage's JSON API, as far as reading a study's files needs it: it answers any page (CORS), and takes byte ranges.
import { ServiceError, json, request } from "./requests.js";

export const STORAGE = "https://storage.googleapis.com";
const at = (bucket) => `${STORAGE}/storage/v1/b/${encodeURIComponent(bucket)}/o`;

/** The files under a prefix -> [{bucket, name, size, content}]. content: their fingerprint. */
export async function listFiles({ bucket, prefix }, { signal, retryMs } = {}) {
  const files = [];
  for (let page = ""; ; ) {
    const query = new URLSearchParams({ prefix, fields: "items(name,size,md5Hash,crc32c),nextPageToken", ...(page ? { pageToken: page } : {}) });
    const answer = await request(`${at(bucket)}?${query}`, { signal, retryMs, read: json });
    for (const { name, size, md5Hash, crc32c } of answer.items || []) files.push({ bucket, name, size: Number(size), content: md5Hash || crc32c });
    page = answer.nextPageToken;
    if (!page) return files;
  }
}

/** Bytes [from, to) of a file: a Blob. */
export async function readFile({ bucket, name, size }, from, to, { signal, retryMs } = {}) {
  const isWhole = from === 0 && to >= size;
  const end = Math.min(to, size);
  const blob = await request(`${at(bucket)}/${encodeURIComponent(name)}?alt=media`, {
    signal,
    retryMs,
    headers: isWhole ? {} : { Range: `bytes=${from}-${end - 1}` },
    read: async (response) => {
      const body = await response.blob();
      return !isWhole && response.status === 200 ? body.slice(from, end) : body; // a server may send all of it
    },
  });
  if (blob.size !== end - from) throw new ServiceError("the file was cut short");
  return blob;
}
