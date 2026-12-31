// Requests to a server that a source of the start screen reads from. A failure of the network or of the server is tried again before it is told; an
// abort rejects with the signal's reason. ServiceError has the HTTP `status`, 0 without an answer.

export const RETRY_MS = Object.freeze([500, 2000]);
const ANSWER_MS = 60000; // until an answer begins

export class ServiceError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
  }
}

const mayPass = (status) => !status || status === 408 || status === 429 || status >= 500;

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

async function once(url, { signal, read, final, ...init }) {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new ServiceError("no answer")), ANSWER_MS);
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", ...init, signal: signal ? AbortSignal.any([signal, late.signal]) : late.signal });
    clearTimeout(timer);
    if (!response.ok) throw new ServiceError(`HTTP ${response.status}`, response.status);
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

/** fetch's options, and `read(response)`: what the answer is. `retryMs`: the pauses before it is tried again. `final`: HTTP statuses that are not. */
export async function request(url, { retryMs = RETRY_MS, ...given }) {
  const { signal, final = [] } = given;
  for (let n = 0; ; n += 1) {
    if (signal) signal.throwIfAborted();
    try {
      return await once(url, given);
    } catch (error) {
      if (signal && signal.aborted) throw signal.reason;
      const told = error instanceof ServiceError ? error : new ServiceError((error && error.message) || String(error));
      if (!mayPass(told.status) || final.includes(told.status) || n >= retryMs.length) throw told;
    }
    await pause(retryMs[n], signal);
  }
}

export const json = (response) => response.json();
