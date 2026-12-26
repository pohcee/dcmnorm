// httpModel({ url, headers, credentials, fetch }): a `send` for runModel that posts the request to a server of the host's, which
// asks the model: a key of the model's belongs there, never in the page. The body is the request as JSON, each image with `data`
// (base64) in place of `blob`; the answer is JSON. `headers`: an object, or a function that gives one (a token that is renewed).

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The request as it is sent: JSON. */
export async function toJson(request) {
  const images = await Promise.all(request.images.map(async ({ blob, ...image }) => ({ ...image, data: await base64(blob) })));
  return JSON.stringify({ ...request, images });
}

export function httpModel({ url, headers = {}, credentials = "same-origin", fetch: ask = globalThis.fetch }) {
  if (!url) throw new TypeError("httpModel: url must be given");
  return async function send(request, { signal }) {
    const own = typeof headers === "function" ? await headers() : headers;
    const response = await ask(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...own },
      body: await toJson(request),
      credentials,
      redirect: "error", // the pictures go to that server and no other
      signal,
    });
    if (!response.ok) {
      // What the request did wrong is wrong the next time too.
      const again = response.status >= 500 || response.status === 408 || response.status === 429;
      throw Object.assign(new Error(`the model's server answered ${response.status}`), { status: response.status, retry: again });
    }
    return response.json();
  };
}
