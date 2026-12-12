/**
 * Bulk payloads over HTTP (#426) - the client half of render-server's http/bulk.js.
 *
 * One texture request (studies.mprVolumeTexture / imageStackTexture / imageTexture) as a streamed
 * `POST <render>/bulk/<action>` with body {id, payload}, instead of one WebSocket message on the
 * render socket, where a 100-300 MB texture held up every interactive frame behind it. Same token as
 * the socket, in the Authorization header (never in the URL, #407). The texture's gzip arrives as
 * `Content-Encoding: gzip`, so the browser decodes it natively off the main thread and the result's
 * `texture.compression` is already "none" (the server rewrote it): nothing here or downstream
 * gunzips it again. A "framed" body ([u32 BE meta length][meta JSON][payload]) carries the payload as
 * the websocket does (still gzipped, `compression: "gzip"`).
 *
 * Resolves with the same object the websocket result is ({...meta, dataBytes}) plus `wireBytes`, the
 * payload's size as sent. Rejects with:
 *   - code "CANCELLED" when `signal` aborted it (the server cancels the export when the fetch goes away);
 *   - `bulkAnswer: true` when render-server's route itself refused the request for a reason the
 *     websocket would give too (400/403/404, or an error with an errorCode such as
 *     GPU_VOLUME_TOO_LARGE) - the caller reports it as is;
 *   - anything else (network, a load balancer's or Cloud Armor's answer, 401, a 5xx without an
 *     errorCode, a cut body): the caller falls back to the websocket.
 *
 * No DOM or window: usable from a Worker (#428) as well as from RenderSocket.
 */

const RENDER_BULK_HTTP_ACTIONS = Object.freeze([
  "studies.mprVolumeTexture",
  "studies.imageStackTexture",
  "studies.imageTexture",
]);

// <render>/ws -> <render> over http(s): the warm route's derivation (js/utils.js warmStudy).
function renderBulkHttpBase(wsUrl) {
  return String(wsUrl || "").replace(/^ws/, "http").replace(/\?.*$/, "").replace(/\/ws$/, "");
}

function renderBulkBase64Json(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

// headers: {get(name)}; bytes: the body (already decoded by the browser when it had a Content-Encoding).
function parseRenderBulkResponse(headers, bytes) {
  const kind = headers.get("X-SB-Body");
  const wireHeader = Number(headers.get("X-SB-Payload-Bytes"));
  let meta;
  let dataBytes;
  if (kind === "texture") {
    const metaHeader = headers.get("X-SB-Meta");
    if (!metaHeader) throw new Error("Bulk response without its meta");
    meta = renderBulkBase64Json(metaHeader);
    dataBytes = bytes;
  } else if (kind === "framed") {
    if (bytes.length < 4) throw new Error("Bulk response too small");
    const metaLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    if (bytes.length < 4 + metaLength) throw new Error("Bulk response meta incomplete");
    meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + metaLength)));
    dataBytes = bytes.subarray(4 + metaLength);
  } else {
    throw new Error(`Unknown bulk response body: ${kind}`);
  }
  const result = meta && typeof meta === "object" ? { ...meta } : {};
  if (dataBytes.length > 0) result.dataBytes = dataBytes;
  result.wireBytes = Number.isFinite(wireHeader) && wireHeader >= 0 ? wireHeader : dataBytes.length;
  return result;
}

function renderBulkCancelledError() {
  const error = new Error("Request cancelled by the client");
  error.code = "CANCELLED";
  return error;
}

// options: {baseUrl, token, action, id, payload, signal, fetchImpl}
async function renderBulkHttpRequest(options) {
  const { baseUrl, token, action, id, payload, signal } = options;
  const fetchImpl = options.fetchImpl || fetch;
  let response;
  try {
    response = await fetchImpl(`${baseUrl}/bulk/${encodeURIComponent(action)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id, payload }),
      // The Cloud Run session-affinity cookie: the instance that loaded the study answers.
      credentials: "include",
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (signal && signal.aborted) throw renderBulkCancelledError();
    throw error;
  }
  const ours = response.headers.get("X-SB-Bulk") === "1";
  if (!response.ok) {
    let body = null;
    try {
      body = await response.json();
    } catch (_) {
      body = null;
    }
    if (signal && signal.aborted) throw renderBulkCancelledError();
    const error = new Error((body && body.error) || `Bulk request failed (${response.status})`);
    error.status = response.status;
    if (body && body.errorCode) error.code = body.errorCode;
    if (error.code === "CANCELLED") throw error;
    // What the websocket would answer the same way; anything else is worth a retry over it.
    error.bulkAnswer = ours && response.status !== 401 && (response.status < 500 || !!(body && body.errorCode));
    throw error;
  }
  if (!ours) throw new Error("Bulk response from something other than render-server");
  let bytes;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (signal && signal.aborted) throw renderBulkCancelledError();
    throw error;
  }
  return parseRenderBulkResponse(response.headers, bytes);
}
