// Google's sign-in in the browser (Google Identity Services, https://developers.google.com/identity/oauth2/web/guides/use-token-model): a popup of Google's gives
// an access token, which is kept in memory only and is good for about an hour. A new one takes a press of the reader. The page needs no server for it, only an
// OAuth client ID with its own address among the client's JavaScript origins.
import "../../viewer/i18n.js";
import { signInNeeded } from "../access.js";

const { t } = globalThis.DVI18n;
const GOOGLE = "https://accounts.google.com";
const SCRIPT = `${GOOGLE}/gsi/client`;
const EARLY_MS = 60000; // a token is over this long before Google says so

let loading = null;
// Google's script, once for the page. It is asked for when a source that needs it is opened, not before.
function library() {
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const found = () => globalThis.google && globalThis.google.accounts && globalThis.google.accounts.oauth2;
      if (found()) return resolve(found());
      const script = Object.assign(document.createElement("script"), { src: SCRIPT, async: true });
      script.addEventListener("load", () => (found() ? resolve(found()) : reject(new Error("Google's sign-in is not there"))));
      script.addEventListener("error", () => {
        script.remove();
        reject(new Error("Google's sign-in could not be loaded"));
      });
      document.head.append(script);
    });
    loading.catch(() => (loading = null)); // the next press tries again
  }
  return loading;
}

/**
 * clientId: of the page's OAuth client (Google Cloud console, "Web application"). hint: the account's address, when the page knows it.
 * -> {auth(scopes): for the `auth` of a source, signOut()}
 */
export function googleSignIn({ clientId, hint } = {}) {
  if (typeof clientId !== "string" || !clientId) throw new TypeError("googleSignIn: clientId is needed");
  const tokens = new Map(); // scopes -> {token, until}

  function ask(oauth2, scope, signal) {
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason);
      if (signal) signal.addEventListener("abort", stop, { once: true });
      const refused = () => reject(new Error(t("Access wasn't given")));
      const client = oauth2.initTokenClient({
        client_id: clientId,
        scope,
        ...(hint ? { login_hint: hint } : {}),
        callback: (answer) => {
          if (answer.error || !answer.access_token) return refused();
          if (!oauth2.hasGrantedAllScopes(answer, ...scope.split(" "))) return refused(); // the reader may leave one out
          tokens.set(scope, { token: answer.access_token, until: Date.now() + Number(answer.expires_in) * 1000 - EARLY_MS });
          resolve();
        },
        error_callback: ({ type }) => reject(new Error(type === "popup_failed_to_open" ? t("The browser didn't open the sign-in window") : t("The sign-in window was closed"))),
      });
      client.requestAccessToken();
    });
  }

  return {
    auth(scopes) {
      const scope = [...new Set([scopes].flat())].sort().join(" ");
      if (!scope) throw new TypeError("googleSignIn: auth() needs the scopes");
      return {
        get label() {
          return t("Sign in with Google");
        },
        async headers({ renew = false } = {}) {
          if (renew) tokens.delete(scope);
          const known = tokens.get(scope);
          if (known && known.until > Date.now()) return { Authorization: `Bearer ${known.token}` };
          library().catch(() => {}); // there by the time of the press: a popup that comes long after one is blocked
          throw signInNeeded();
        },
        signIn: async ({ signal } = {}) => ask(await library(), scope, signal),
      };
    },
    /** Forgets the tokens. What the reader has allowed stays allowed: they take that back in their Google account. */
    signOut: () => tokens.clear(),
  };
}
/** What a page's policy has to allow. */
googleSignIn.connect = Object.freeze({ "script-src": Object.freeze([SCRIPT]), "connect-src": Object.freeze([`${GOOGLE}/gsi/`]), "frame-src": Object.freeze([`${GOOGLE}/gsi/`]) });
