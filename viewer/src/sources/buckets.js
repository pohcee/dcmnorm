// Google Cloud Storage's JSON API, as far as reading a study's files needs it: it answers any page (CORS), and takes byte ranges.
import { ServiceError, json, request } from "./requests.js";

export const STORAGE = "https://storage.googleapis.com";
const at = (bucket) => `${STORAGE}/storage/v1/b/${encodeURIComponent(bucket)}/o`;

const fileOf = (bucket, { name, size, md5Hash, crc32c }) => ({ bucket, name, size: Number(size), content: md5Hash || crc32c });

/** The files under a prefix -> [{bucket, name, size, content}]. content: their fingerprint. most: more than that many are not looked for; more than `most` come when there are. */
export async function listFiles({ bucket, prefix }, { signal, retryMs, most = Infinity } = {}) {
  const files = [];
  for (let page = ""; ; ) {
    const query = new URLSearchParams({ prefix, fields: "items(name,size,md5Hash,crc32c),nextPageToken", ...(page ? { pageToken: page } : {}) });
    const answer = await request(`${at(bucket)}?${query}`, { signal, retryMs, read: json });
    // A folder itself may be there as an empty file.
    files.push(...(answer.items || []).map((item) => fileOf(bucket, item)).filter(({ name }) => !name.endsWith("/")));
    page = answer.nextPageToken;
    if (!page || files.length > most) return files;
  }
}

/** What lies in one folder, a page of it -> {folders: [prefix], files, next: the page after it, or ""}. */
export async function listFolder({ bucket, prefix }, { signal, retryMs, page = "" } = {}) {
  const query = new URLSearchParams({ prefix, delimiter: "/", maxResults: "500", fields: "prefixes,items(name,size,md5Hash,crc32c),nextPageToken", ...(page ? { pageToken: page } : {}) });
  const answer = await request(`${at(bucket)}?${query}`, { signal, retryMs, read: json });
  // The folder itself may be there as an empty file.
  const files = (answer.items || []).map((item) => fileOf(bucket, item)).filter(({ name }) => !name.endsWith("/"));
  return { folders: answer.prefixes || [], files, next: answer.nextPageToken || "" };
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
