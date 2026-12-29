// The sign-in of a source of the start screen: which headers a request to its server gets, and what happens when they are no longer good. `auth` is the page's
// (docs/viewer.md "Sign-in"), or google/sign-in.js's:
//
//   headers({ signal, renew }) -> Promise<{ Authorization: "..." }>    before each request. renew: the server refused the last ones.
//   signIn?({ signal }) -> Promise<void>                               asks the reader, from a press. When headers() rejects with the code DV_SIGN_IN, the
//                                                                      requests wait until it is through.
//   label?: the button's text
//
// The headers go to the origins that the source names, and to no other.
import { ServiceError, request } from "./requests.js";

export const SIGN_IN = "DV_SIGN_IN";
export const signInNeeded = (message = "sign in first") => Object.assign(new Error(message), { code: SIGN_IN });

export function checkAuth(auth, who) {
  if (auth === undefined || auth === null) return null;
  if (typeof auth.headers !== "function") throw new TypeError(`${who}: auth needs headers()`);
  return auth;
}

export class Access {
  constructor(auth, origins) {
    this.auth = auth;
    this.origins = new Set(origins);
    this.isNeeded = false;
    this.listeners = new Set();
    this.waiting = new Set();
    this.renewing = null;
  }

  /** listener(): the reader has to sign in, or no longer (isNeeded). -> off() */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _say(isNeeded) {
    if (this.isNeeded === isNeeded) return;
    this.isNeeded = isNeeded;
    for (const listener of [...this.listeners]) listener();
  }

  /** From a press. Rejects when the reader doesn't, or may not. */
  async signIn(signal) {
    await this.auth.signIn({ signal });
    this._say(false);
    for (const go of [...this.waiting]) go();
  }

  _signedIn(signal) {
    return new Promise((resolve, reject) => {
      const end = (settle) => () => {
        this.waiting.delete(go);
        if (signal) signal.removeEventListener("abort", stop);
        settle();
      };
      const go = end(resolve);
      const stop = end(() => reject(signal.reason));
      this.waiting.add(go);
      if (signal) signal.addEventListener("abort", stop, { once: true });
      this._say(true);
    });
  }

  // Waits for the reader where that is what it takes.
  async headers(signal, renew = false) {
    for (let again = renew; ; again = false) {
      if (signal) signal.throwIfAborted();
      try {
        return { ...(await this.auth.headers({ signal, renew: again })) };
      } catch (error) {
        if (!error || error.code !== SIGN_IN || typeof this.auth.signIn !== "function") throw error;
      }
      await this._signedIn(signal);
    }
  }

  // Many requests are refused at once: new headers are asked for once.
  async _renewed(refused, signal) {
    if (!this.renewing) {
      const same = (headers) => JSON.stringify(headers) === JSON.stringify(refused);
      const renewing = (async () => {
        const now = await this.headers(undefined);
        return same(now) ? this.headers(undefined, true) : now;
      })().finally(() => (this.renewing = null));
      renewing.catch(() => {});
      this.renewing = renewing;
    }
    if (!signal) return this.renewing;
    let stop;
    const stopped = new Promise((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    });
    return Promise.race([this.renewing, stopped]).finally(() => signal.removeEventListener("abort", stop));
  }

  /** requests.js's request(), signed in. */
  request = async (url, options) => {
    if (!this.auth || !this.origins.has(new URL(url).origin)) return request(url, options);
    // A server that sends the browser elsewhere doesn't take the sign-in there.
    const ask = (own) => request(url, { redirect: "error", ...options, headers: { ...options.headers, ...own } });
    const own = await this.headers(options.signal);
    try {
      return await ask(own);
    } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 401) throw error;
    }
    return ask(await this._renewed(own, options.signal));
  };
}
