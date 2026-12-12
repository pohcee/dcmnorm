function getPortalStateStorageKey() {
  return "sb-portal-state";
}

function defaultPortalState() {
  return { "bearer-token": null, "identity-token": null, "presets": [] };
}

function loadPortalState() {
  try {
    var raw = localStorage.getItem(getPortalStateStorageKey());
    if (!raw) return defaultPortalState();
    var parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaultPortalState();
    // Ensure required properties exist
    if (!parsed["presets"] || !Array.isArray(parsed["presets"])) {
      parsed["presets"] = [];
    }
    if (!parsed.hasOwnProperty("bearer-token")) {
      parsed["bearer-token"] = null;
    }
    // identity-token (Google login only) proves who signed in, not which org they're acting
    // as - see js/utils.js's selectOrgToken/switchOrg and routes.js's my-orgs/select-org.
    if (!parsed.hasOwnProperty("identity-token")) {
      parsed["identity-token"] = null;
    }
    return parsed;
  } catch (e) {
    console.error("Error loading portal state:", e);
    return defaultPortalState();
  }
}

function savePortalState(state) {
  try {
    localStorage.setItem(getPortalStateStorageKey(), JSON.stringify(state));
  } catch (e) {
    console.error("Error saving portal state:", e);
  }
}

// Migrate old token storage format to new unified portal state
function migrateOldStorageData() {
  try {
    var oldTokenRaw = localStorage.getItem("x-access-token");

    if (!oldTokenRaw) {
      return; // No old data to migrate
    }

    // Load existing state or create new
    var state = loadPortalState();

    // Migrate old token (only if not already present in new state)
    if (!state["bearer-token"]) {
      try {
        var oldToken = JSON.parse(oldTokenRaw);
        state["bearer-token"] = oldToken.token || oldToken;
      } catch (e) {
        console.warn("Could not parse old token:", e);
      }
    }

    // Save migrated data
    savePortalState(state);

    // Clean up old key
    localStorage.removeItem("x-access-token");
  } catch (e) {
    console.error("Error migrating old storage data:", e);
  }
}

// Ensure portal state structure is valid and initialized
function ensurePortalStateInitialized() {
  try {
    var state = loadPortalState();
    // loadPortalState already ensures proper structure, just save it back
    savePortalState(state);
  } catch (e) {
    console.error("Error initializing portal state:", e);
  }
}

// Load search presets from portal state
function loadSearchPresets() {
  var state = loadPortalState();
  return state.presets || [];
}

// Save search presets to portal state
function saveSearchPresets(presets) {
  try {
    var state = loadPortalState();
    state["presets"] = presets;
    savePortalState(state);
  } catch (e) {
    console.error("Error saving search presets:", e);
  }
}

// Session lifetime (api-server's createSessionToken, 12h). A Google session is renewed through a
// quiet Google round trip (prompt=none - no Google page shown while the browser is still signed
// in) that lands back on the same page in the same org. It's renewed early, on any page load in
// its last SESSION_REFRESH_WINDOW_MS - in practice the next return to the worklist or the next
// study opened - so it never runs out in the middle of a read. The once-a-minute watch is the
// backstop for a page left open, e.g. a worklist on a reading-room screen overnight. A password
// session can't be renewed without the user, so it just ends at expiry.
var SESSION_REFRESH_WINDOW_MS = 4 * 60 * 60 * 1000;
var SESSION_LAST_CALL_MS = 10 * 60 * 1000;
var SESSION_WATCH_INTERVAL_MS = 60 * 1000;
var sessionRefreshInProgress = false;
var sessionWatchTimer = null;

function getSessionExpiryMs(token) {
  var payload = parseJwtPayload(token);
  return payload && payload.exp ? payload.exp * 1000 : null;
}

// Navigates to the api-server's Google start route (see routes.js's googleAuthStart). Returns
// false, without navigating, for a session that can't be renewed this way: a password login.
function refreshSession() {
  if (sessionRefreshInProgress) return true;
  var payload = parseJwtPayload(getStoredBearerToken());
  if (!payload || payload.auth_method !== "google") return false;
  sessionRefreshInProgress = true;
  var params = new URLSearchParams({
    silent: "1",
    org: payload.customer_id || "",
    return: window.location.pathname + window.location.search,
  });
  if (payload.email) params.set("hint", payload.email);
  window.location = getApiHost() + "/auth/google/start?" + params.toString();
  return true;
}

function maybeRefreshSession(windowMs) {
  var expiresAt = getSessionExpiryMs(getStoredBearerToken());
  if (expiresAt === null || expiresAt - Date.now() > windowMs) return false;
  return refreshSession();
}

function startSessionWatch(token) {
  if (sessionWatchTimer) return;
  var currentToken = token;
  sessionWatchTimer = setInterval(function () {
    // Another tab may have renewed the session already - pick its token up instead of
    // renewing again.
    var stored = getStoredBearerToken();
    if (stored && stored !== currentToken) {
      currentToken = stored;
      $.ajaxSetup({ headers: { Authorization: `Bearer ${stored}` } });
    }
    if (maybeRefreshSession(SESSION_LAST_CALL_MS)) return;
    var expiresAt = getSessionExpiryMs(currentToken);
    if (expiresAt !== null && expiresAt <= Date.now()) removeAccessToken();
  }, SESSION_WATCH_INTERVAL_MS);
}

function initAccessTokenCheck() {
  if (typeof Storage === "undefined") {
    alert("Browser needs to support local storage!");
    return { error: "Browser needs to support local storage!" };
  }
  var urlParams = getUrlParameters();
  // A Google login comes back with its tokens in the URL fragment (api-server's
  // portalRedirect - a fragment never reaches a server log); the root login page still passes
  // ?token= in the query.
  var hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  var token = hashParams.get("token") || urlParams["token"];
  var identityToken = hashParams.get("identity") || urlParams["identity"];
  if (token) {
    // Token came from the URL - save it to storage for future use
    var state = loadPortalState();
    state["bearer-token"] = token;
    // A multi-org Google login (see api-server's googleAuthCallback) rides the identity token
    // along too, so the account menu's org-switcher works right away without a fresh Google
    // redirect just to switch orgs - see initOrgSwitcher/switchOrg below. Left alone when
    // absent: the root login page's org picker stores it itself, then passes only ?token=.
    if (identityToken) {
      state["identity-token"] = identityToken;
    }
    savePortalState(state);
    // Drop the token(s) from the visible URL now that they're saved to storage - leaving them
    // there both exposes them (shoulder-surfing, browser/proxy history) and breaks switchOrg()'s
    // reload: a stale ?token= left in the address bar would keep re-overwriting the freshly
    // selected org's token in storage on every subsequent load of this same URL. Only removes
    // token/identity, not the whole query string: other parameters (studyinstanceuid, rs, ...)
    // still need to be there when getStudyUid() reads window.location fresh a moment later.
    if (window.history && window.history.replaceState) {
      var remainingParams = new URLSearchParams(window.location.search);
      remainingParams.delete("token");
      remainingParams.delete("identity");
      var remainingSearch = remainingParams.toString();
      hashParams.delete("token");
      hashParams.delete("identity");
      var remainingHash = hashParams.toString();
      window.history.replaceState(
        null,
        "",
        window.location.pathname + (remainingSearch ? "?" + remainingSearch : "") + (remainingHash ? "#" + remainingHash : ""),
      );
    }
  } else {
    var state = loadPortalState();
    var bearerToken = state["bearer-token"];
    if (!bearerToken) {
      return { error: "No token available!" };
    }
    // Handle both string tokens and token objects
    token = typeof bearerToken === "string" ? bearerToken : bearerToken.token || bearerToken;
  }
  $.ajaxSetup({
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  // On its way out to Google and straight back - the page carries on loading meanwhile, and
  // removeAccessToken stays a no-op so a 401 from that can't redirect over the refresh.
  if (maybeRefreshSession(SESSION_REFRESH_WINDOW_MS)) {
    return { token: token, refreshing: true };
  }
  var expiresAt = getSessionExpiryMs(token);
  if (expiresAt !== null && expiresAt <= Date.now()) {
    var expiredState = loadPortalState();
    expiredState["bearer-token"] = null;
    expiredState["identity-token"] = null;
    savePortalState(expiredState);
    return { error: "Session expired" };
  }
  startSessionWatch(token);
  return { token: token };
}

// The session in this page is over (logout, an expired session or a 401 - all through removeAccessToken -
// or an org switch): `sb-session-end` on window, synchronously, before the page navigates away. The
// worklist closes the reading station's viewer windows on it (#700). reason: "logout" | "switch-org".
function notifySessionEnd(reason) {
  try {
    window.dispatchEvent(new CustomEvent("sb-session-end", { detail: { reason: reason } }));
  } catch (e) {
    console.warn("sb-session-end listener failed", e);
  }
}

// Logout from any page (#708): with the browser cache's "Clear on sign-out" on (the default), leave a
// note that the cache must be emptied. js/cache-manager.js (createBrowserCacheSettings, same keys)
// empties it on the next page that loads it - the sign-in page this one goes to, else the next
// worklist or viewer - before anything reads it. Only an explicit Logout: an expired session keeps
// the cache. Capture phase, so it runs before the page's own handler navigates away.
function markBrowserCacheClearOnSignOut() {
  try {
    if (localStorage.getItem("sb-cache-clear-on-signout") !== "0") localStorage.setItem("sb-cache-clear-pending", "1");
    // File import (#1493): what the browser kept to resume an import is cleared on every sign-out, whatever the cache
    // setting; the import page clears it (portal/js/import/import-store.js, same key) when it next loads.
    localStorage.setItem("sb-import-clear-pending", "1");
  } catch (e) {
    // Storage blocked: nothing was cached either.
  }
}

// Logout revokes this session's token on the server (#407, POST /auth/logout) before the page clears its own copy, so a
// copy of it anywhere else stops working too. Best effort: `keepalive` lets the request finish while the page navigates
// away, and offline or failing, the sign-out here goes ahead regardless. In a group-reading viewer the portal's own
// token (__sbHomeToken), not the study org's, is the session being signed out of.
function revokeSessionOnServer() {
  try {
    var token = typeof window.__sbHomeToken === "function" ? window.__sbHomeToken() : getStoredBearerToken();
    if (!token || typeof fetch !== "function") return;
    fetch(getApiHost() + "/auth/logout", {
      method: "POST",
      keepalive: true,
      cache: "no-store",
      headers: { Authorization: "Bearer " + token },
    }).catch(function () {
      // Offline, or the session had already ended.
    });
  } catch (e) {
    // Never in the way of signing out.
  }
}

if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener(
    "click",
    function (event) {
      if (event.target && event.target.closest && event.target.closest("#perform-logout")) {
        revokeSessionOnServer();
        markBrowserCacheClearOnSignOut();
      }
    },
    true
  );
}

function removeAccessToken() {
  if (sessionRefreshInProgress) return;
  notifySessionEnd("logout");
  if (typeof Storage !== "undefined") {
    var state = loadPortalState();
    state["bearer-token"] = null;
    state["identity-token"] = null;
    savePortalState(state);
  }
  window.location = "/";
}

function getStoredBearerToken() {
  var state = loadPortalState();
  var bearerToken = state["bearer-token"];
  if (!bearerToken) return null;
  return typeof bearerToken === "string" ? bearerToken : bearerToken.token || null;
}

function getStoredIdentityToken() {
  var state = loadPortalState();
  return state["identity-token"] || null;
}

// Kicks off the Google OAuth redirect flow (see api-server's /auth/google/start). Full-page
// navigation, not a fetch call - Google's consent screen has to be the top-level page.
function startGoogleLogin() {
  window.location = getApiHost() + "/auth/google/start";
}

// Which orgs the currently Google-authenticated identity belongs to (see routes.js's
// getMyOrgs) - used both right after the Google redirect (to auto-select or show a picker)
// and by the portal's org-switcher to repopulate its menu.
async function fetchMyOrgs(identityToken) {
  const result = await request("/auth/my-orgs", {
    method: "GET",
    isApi: true,
    logoutOnUnauthorized: false,
    headers: { Authorization: `Bearer ${identityToken}` },
  });
  return (result && result.orgs) || [];
}

// Exchanges the identity token for an org-scoped access token (routes.js's selectOrg) and
// stores both - the identity token stays around so the org-switcher can call this again later
// without a fresh Google redirect. Returns the new access token.
async function selectOrg(orgId, identityToken) {
  const result = await request("/auth/select-org", {
    method: "POST",
    isApi: true,
    logoutOnUnauthorized: false,
    data: { orgId: orgId },
    headers: { Authorization: `Bearer ${identityToken}` },
  });
  var state = loadPortalState();
  state["bearer-token"] = result.token;
  state["identity-token"] = identityToken;
  savePortalState(state);
  return result.token;
}

function parseJwtPayload(token) {
  if (!token || typeof token !== "string") return null;
  var parts = token.split(".");
  if (parts.length < 2) return null;

  try {
    var base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    var padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    var decoded = atob(padded);
    return JSON.parse(decoded);
  } catch (_) {
    return null;
  }
}

function getLoggedInPortalUsername() {
  var payload = parseJwtPayload(getStoredBearerToken());
  if (!payload || typeof payload !== "object") return "";
  var username = (payload.username || payload.user || payload.sub || "").toString().toLowerCase();
  var customerId = (payload.customer_id || payload.customerId || payload.org || "").toString().toLowerCase();
  if (customerId && username) return `${customerId}/${username}`;
  return (username || customerId || "").toLowerCase();
}

// Populates and reveals the "Switch Org" row inside the account dropdown (hidden by default
// in each portal page's markup) - a no-op for a password-login session (no identity token
// stored) or a Google session tied to only one org, since there's nothing to switch between.
async function initOrgSwitcher(selector) {
  var identityToken = getStoredIdentityToken();
  if (!identityToken) return;

  var elem = $(selector || "#org-switcher");
  if (!elem.length) return;

  try {
    var orgs = await fetchMyOrgs(identityToken);
    if (orgs.length <= 1) return;

    var currentOrg = (parseJwtPayload(getStoredBearerToken()) || {}).customer_id;
    var menu = $("#org-switcher-list").empty();
    orgs.forEach(function (orgId) {
      var label = orgId + (orgId === currentOrg ? " (current)" : "");
      var link = $("<a>").attr("href", "#").text(label).on("click", function (e) {
        e.preventDefault();
        switchOrg(orgId, identityToken);
      });
      menu.append($("<li>").append(link));
    });
    elem.show();
  } catch (error) {
    // The identity token only lights up this menu - an expired one (it's renewed with the
    // session, so this should be rare) just hides the switcher until the next renewal, it never
    // ends the session it rides along with.
    if (error && error.status === 401) {
      var state = loadPortalState();
      state["identity-token"] = null;
      savePortalState(state);
    }
    console.error("Could not load org list for switcher:", error);
  }
}

// Wires up the top-right account dropdown shared by every portal page: the "Profile" item
// (shows username/org/email in a modal) and the "Switch Org" item (expands inline into the
// org list built by initOrgSwitcher above, instead of navigating away like a normal dropdown
// link). Call once per page in place of the old bare initOrgSwitcher() call.
function initAccountMenu() {
  $("#view-profile-link").on("click", function (e) {
    e.preventDefault();
    populateUserProfileModal();
    $("#userProfileModal").modal("show");
  });

  // stopPropagation keeps Bootstrap's dropdown plugin from treating this as an outside click
  // and closing the whole account menu before the nested org list can expand. blur() drops the
  // browser's own focus outline right after the click, so this row's .dropdown-menu>li>a:focus
  // highlight (blue bg/white text) doesn't stay lit indefinitely - it's an expand toggle, not a
  // selection, so it shouldn't look permanently "selected" once acted on.
  $("#switch-org-toggle").on("click", function (e) {
    e.preventDefault();
    e.stopPropagation();
    $(this).blur();
    $("#org-switcher-list").slideToggle(150);
  });

  // Collapse the nested org list on close so it doesn't reopen already-expanded next time.
  $("#user-account-menu").on("hide.bs.dropdown", function () {
    $("#org-switcher-list").hide();
  });

  initOrgSwitcher();
}

// Fills in the account dropdown's "Profile" modal. Username/org/email all come from the
// org-scoped access token now (see api-server's issueAccessToken, which stamps in
// config.users[]'s email regardless of login method) - falls back to the Google identity
// token's email, for a session minted before that field existed, then an em dash for a user
// with no email on file at all (a password-login user isn't required to have one).
function populateUserProfileModal() {
  var payload = parseJwtPayload(getStoredBearerToken()) || {};
  var identityPayload = parseJwtPayload(getStoredIdentityToken());
  $("#profileModalUsername").text(payload.username || "Unknown");
  $("#profileModalOrg").text(payload.customer_id || "Unknown");
  $("#profileModalEmail").text(payload.email || (identityPayload && identityPayload.email) || "—");
  // Every page's Profile dialog has the same footer; the button is added here once rather than in each page.
  var footer = $("#userProfileModal .modal-footer");
  if (footer.length && !$("#profileModalSignOutAll").length) {
    $("<button type='button' class='btn btn-default pull-left' id='profileModalSignOutAll'>")
      .text("Sign out of all sessions")
      .attr("title", "Signs this account out on every device and browser, this one included")
      .on("click", function () {
        signOutAllSessions();
      })
      .prependTo(footer);
  }
}

// Sign out everywhere (#407, POST /auth/sessions/revoke): every session of this account ends - other browsers and
// devices within a minute or so, this one now. Unlike Logout this must reach the server, so a failure says so and
// leaves the session as it was.
async function signOutAllSessions() {
  if (!confirm("Sign out of all sessions?\n\nThis account is signed out on every device and browser, this one included.")) return false;
  try {
    await request("/auth/sessions/revoke", { method: "POST", isApi: true, data: {}, logoutOnUnauthorized: false, alertOnError: false });
  } catch (error) {
    console.error("Sign out of all sessions failed:", error);
    alert("Could not sign out of all sessions. Check your connection and try again.");
    return false;
  }
  markBrowserCacheClearOnSignOut();
  removeAccessToken();
  return true;
}

// Swaps in a new org-scoped access token (see js/utils.js's selectOrg) without a fresh Google
// redirect, then reloads so the whole page picks it up the same way a normal login would.
async function switchOrg(orgId, identityToken) {
  try {
    await selectOrg(orgId, identityToken);
    notifySessionEnd("switch-org");
    window.location.reload();
  } catch (error) {
    alert("Could not switch organization. Please try again.");
    console.error(error);
  }
}

function renderLoggedInPortalUser(selector) {
  var target = selector || "#active-username";
  var username = getLoggedInPortalUsername();
  var elem = $(target);
  if (!elem.length) return;
  elem.text(username || "Unknown");

  // systemAdmin (see api-server's issueAccessToken/config.js's validateAndRestoreUsers) marks
  // a SafeBridge staff account embedded in this org's own user list - flag it visibly in the
  // account menu so it's never mistaken for one of the org's own admins, even though it's
  // hidden from the org's Users panel itself (getServerConfig/getUsers).
  var payload = parseJwtPayload(getStoredBearerToken());
  $("#systemadmin-badge").toggle(!!(payload && payload.systemAdmin));
}

// The local viewer (#1513, local/index.html sets window.SB_MODE = "local" first) has no API and no render-server: a call
// that would reach either is a bug, so it throws instead of quietly sending study data somewhere.
function sbLocalModeNoServer(what) {
  if (typeof window !== "undefined" && window.SB_MODE === "local") throw new Error(what + " is not available in the local viewer (no server)");
}

function getApiHost() {
  sbLocalModeNoServer("getApiHost()");
  if (window.location.host === "safebridge.io") return "https://safebridge.io/api/v1";
  return `http://${window.location.hostname}:8888/api/v1`;
}

// Asks render-server to start fetching a study into its caches before the viewer opens it (#430):
// POST <render>/warm (same JWT as the viewer's websocket; the server answers at once and fetches in
// the background). Fire-and-forget - a failed warm only means the open is as cold as before. Each
// study is warmed at most once per page.
var warmedStudyUids = new Set();
function warmStudy(studyUid, options) {
  if (typeof window !== "undefined" && window.SB_MODE === "local") return; // nothing to warm: no render-server
  try {
    if (!studyUid || warmedStudyUids.has(studyUid)) return;
    warmedStudyUids.add(studyUid);
    var base = getRenderWsHost().replace(/^ws/, "http").replace(/\/ws$/, "");
    var token = typeof getStoredBearerToken === "function" ? getStoredBearerToken() : null;
    if (!token) return;
    fetch(base + "/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ studyInstanceUID: studyUid }),
      keepalive: !!(options && options.keepalive),
      credentials: "include",
    }).catch(function () {});
  } catch (e) {
    // Best-effort only.
  }
}

function getRenderWsHost() {
  sbLocalModeNoServer("getRenderWsHost()");
  if (window.location.host === "safebridge.io") return "wss://safebridge.io/render/v1/ws";
  return `ws://${window.location.hostname}:8890/render/v1/ws`;
}

function getUrlParameters() {
  var vars = [],
    hash;
  var hashes = window.location.href.slice(window.location.href.indexOf("?") + 1).split("&");
  for (var i = 0; i < hashes.length; i++) {
    hash = hashes[i].split("=");
    // Decode URL-encoded parameter values
    vars[hash[0]] = hash[1] ? decodeURIComponent(hash[1]) : hash[1];
  }
  return vars;
}

function syntaxHighlight(json) {
  if (typeof json != "string") {
    json = JSON.stringify(json, undefined, 2);
  }
  json = json.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return json.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    function (match) {
      var cls = "number";
      if (/^"/.test(match)) {
        if (/:$/.test(match)) {
          cls = "key";
        } else {
          cls = "string";
        }
      } else if (/true|false/.test(match)) {
        cls = "boolean";
      } else if (/null/.test(match)) {
        cls = "null";
      }
      return '<span class="' + cls + '">' + match + "</span>";
    }
  );
}

function createGUID() {
  function s4() {
    return Math.floor((1 + Math.random()) * 0x10000)
      .toString(16)
      .substring(1);
  }

  return s4() + s4() + "-" + s4() + "-" + s4() + "-" + s4() + "-" + s4() + s4() + s4();
}

// Simple HTTP request method with consistent error handling
// Handles both API calls and local resource fetches with appropriate configuration
async function request(urlOrPath, config = {}) {
  const {
    method = 'GET',
    data = null,
    isApi = false,
    // false for a call authorized by something other than the session (the org-switcher's
    // identity token) - its 401 says nothing about whether the session itself is still good.
    logoutOnUnauthorized = true,
    // false for a background call whose caller handles the failure itself (#962): no native alert() on a 500 or a
    // network failure. The rejection is the same either way.
    alertOnError = true,
    headers = {},
    cache = 'no-store',
    ...otherOptions
  } = config;

  try {
    // Construct full URL if this is an API call and path is relative
    const url = isApi && !urlOrPath.startsWith('http') 
      ? getApiHost() + urlOrPath 
      : urlOrPath;
    
    // Build headers based on whether this is an API call
    const fetchHeaders = { ...headers };
    
    if (isApi) {
      // Content-Type only makes sense (and is only sent) when there's actually a body - beyond
      // being technically meaningless on a bodyless GET, `Content-Type: application/json` is NOT
      // one of the CORS-safelisted header values, so setting it unconditionally turned every
      // single GET call (not just ones that send data) into a non-simple cross-origin request
      // requiring its own preflight - real, avoidable overhead on the hot path, and one more
      // thing that has to succeed before the actual request is even attempted.
      if (method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') {
        fetchHeaders['Content-Type'] = fetchHeaders['Content-Type'] || 'application/json';
      }

      // Get token directly from storage for API calls
      if (!fetchHeaders.Authorization) {
        const state = loadPortalState();
        const bearerToken = state["bearer-token"];
        if (bearerToken) {
          // Handle both string tokens and token objects
          const token = typeof bearerToken === "string" ? bearerToken : bearerToken.token || bearerToken;
          fetchHeaders.Authorization = `Bearer ${token}`;
        }
      }
    }

    // Build fetch options
    const fetchOptions = {
      method: method.toUpperCase(),
      headers: fetchHeaders,
      cache: cache,
      ...otherOptions
    };

    // Add body for POST, PUT, PATCH requests
    if (data && ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
      fetchOptions.body = typeof data === 'string' ? data : JSON.stringify(data);
    }

    // Execute the fetch
    const response = await fetch(url, fetchOptions);
    
    // Check if response is ok (status 200-299)
    if (!response.ok) {
      // Handle different error status codes
      switch (response.status) {
        case 400:
          console.log("Server error. Bad request.");
          const badRequestText = await response.text();
          throw new Error(`Bad request: ${badRequestText || 'Invalid request'}`);
        
        case 401:
          // Unauthorized - token is no longer valid (only for API calls)
          if (isApi && logoutOnUnauthorized) {
            removeAccessToken();
          }
          const unauthorized = new Error("Authentication required. Please log in again.");
          unauthorized.status = 401;
          throw unauthorized;
        
        case 500:
          if (alertOnError) alert("Server error. Please contact administrator.");
          const serverErrorText = await response.text();
          throw new Error(`Server error: ${serverErrorText || 'Internal server error'}`);
        
        default:
          console.log("Received error %d from request", response.status);
          const errorText = await response.text();
          // Some routes (e.g. a retention-locked version delete) return a JSON body with a
          // human-readable `error`/`message` instead of a bare status - prefer that verbatim
          // over the generic wrapper below when present.
          let structuredMessage = null;
          try {
            const parsed = JSON.parse(errorText);
            // A code plus a sentence ({error: "staff_read_only", message: "..."}, #827): the sentence.
            if (parsed && typeof parsed.error === 'string' && /^[a-z0-9_]+$/.test(parsed.error) && typeof parsed.message === 'string' && parsed.message) structuredMessage = parsed.message;
            else if (parsed && typeof parsed.error === 'string') structuredMessage = parsed.error;
            else if (parsed && typeof parsed.message === 'string') structuredMessage = parsed.message;
          } catch (parseError) {
            // Not a JSON body - fall through to the raw-text message below
          }
          // status lets a caller tell e.g. a 404/409 apart without parsing the message.
          const failed = new Error(structuredMessage || `Request failed with status ${response.status}: ${errorText || 'Unknown error'}`);
          failed.status = response.status;
          throw failed;
      }
    }

    // Try to parse as JSON, fallback to text if not JSON
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return await response.json();
    } else {
      return await response.text();
    }

  } catch (error) {
    // Errors thrown above (400/401/500/default) are already user-facing Error objects built
    // from a real response - only fetch/connectivity failures reach here as anything else,
    // since those surface as a TypeError from fetch itself. Matching on the error's type
    // instead of hardcoded message substrings means any of those response branches (including
    // a route's own structured `{error: "..."}` message) passes through untouched, rather than
    // being misidentified as a network error and popping an unrelated "contact your
    // administrator" alert on top of it.
    if (!(error instanceof TypeError)) {
      throw error;
    }

    // Handle network errors or other fetch failures (connection refused, server unavailable, etc.)
    console.error("Network or fetch error:", error);
    
    // Check for specific network error types
    if (error.name === 'TypeError' && error.message.includes('fetch')) {
      // Network connection failed - server is likely unavailable
      if (alertOnError) alert("Unable to connect to the server. The server may be unavailable or there may be a network issue. Please contact your system administrator.");
      throw new Error("Server connection failed. Please contact your system administrator.");
    }
    
    // Generic network error
    if (alertOnError) alert("A network error occurred. Please check your connection and try again. If the problem persists, contact your system administrator.");
    throw new Error(`Network error: ${error.message}. Please contact your system administrator.`);
  }
}

// WebGL2's spec floor for MAX_3D_TEXTURE_SIZE is 256 - a real device could report exactly that
// and technically "work", but a volume clamped to 256 voxels/axis is barely useful for MPR, so
// this is a sanity floor for probeGpuTextureCapabilities' `eligible` flag, not a quality target.
var MIN_USABLE_3D_TEXTURE_SIZE = 256;

var _gpuTextureCapabilitiesCache = null;

// Probes whether this browser/device can drive the client-side GPU MPR volume-rendering path
// (js/viewer/gpu-volume-renderer.js) - WebGL2 plus a 3D texture size ceiling large enough to be
// worth using. Memoized (a WebGL context is real, if cheap, browser state - no need to probe more
// than once per page load) and follows this file's existing graceful-fallback idiom (try/catch,
// return a safe "unsupported" shape, never throw) - callers (mpr-controller.js) fall back to the
// existing server-side per-frame reformat pipeline when `eligible` is false, exactly like
// render-socket.js falls back to uncompressed frames when CompressionStream is unavailable.
function probeGpuTextureCapabilities() {
  if (_gpuTextureCapabilitiesCache) return _gpuTextureCapabilitiesCache;

  var result = { webgl2: false, maxTextureSize: null, max3DTextureSize: null, eligible: false, renderer: "", colorBufferFloat: false, colorBufferHalfFloat: false, volumeFloatRender: false };
  try {
    var canvas = document.createElement("canvas");
    var gl = canvas.getContext("webgl2");
    if (gl) {
      result.webgl2 = true;
      result.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      result.max3DTextureSize = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
      result.eligible = result.max3DTextureSize >= MIN_USABLE_3D_TEXTURE_SIZE;
      // The GPU's own name, for this workstation's frame stack limit (#1019, study-store.js's
      // classifyGpuRenderer / gpuMaxStackBytes). Unmasked where the browser allows it.
      var debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
      result.renderer = String((debugInfo && gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || "");
      // The R16F MPR volume (#1072): either extension makes R16F color-renderable, so the volume
      // is converted on the GPU and read back as FLOAT; without both it is converted in JS (still
      // eligible - gpu-volume-renderer.js has a fallback for each step).
      var supported = gl.getSupportedExtensions() || [];
      result.colorBufferFloat = supported.indexOf("EXT_color_buffer_float") >= 0;
      result.colorBufferHalfFloat = supported.indexOf("EXT_color_buffer_half_float") >= 0;
      result.volumeFloatRender = result.colorBufferFloat || result.colorBufferHalfFloat;

      var loseContext = gl.getExtension("WEBGL_lose_context");
      if (loseContext) loseContext.loseContext();
    }
  } catch (e) {
    console.warn("GPU texture capability probe failed:", e);
    result = { webgl2: false, maxTextureSize: null, max3DTextureSize: null, eligible: false, renderer: "", colorBufferFloat: false, colorBufferHalfFloat: false, volumeFloatRender: false };
  }

  _gpuTextureCapabilitiesCache = result;
  return result;
}

// Debug override for the GPU-vs-server-side-fallback render path decision (see
// probeGpuTextureCapabilities), mirroring the existing nocache/purgecache query-param
// convention: `?render=server` forces the existing server-side pipeline even on a GPU-eligible
// client, `?render=client` forces the GPU path even if the capability probe would otherwise say
// no (useful for QA on a machine whose own capability report is itself in question). Any other
// value (or omitted) defers entirely to the real capability probe - returns `null` in that case,
// not a boolean, so callers can tell "no override" apart from "override says use fallback".
// Shared by every 2D/3D GPU-path decision in the viewer (MPR and the large-2D-image path) - see
// decision #9's "one consistent choice per session": both must read this SAME function, not
// invent their own query-param handling.
function getGpuRenderModeOverride() {
  var value = (getUrlParameters()["render"] || "").toLowerCase();
  if (value === "server") return false;
  if (value === "client") return true;
  return null;
}

// The one function every GPU-vs-server-side-fallback decision in the viewer should call (MPR
// AND the 2D large-image path) - combines the debug override with the real capability probe, so
// neither call site reimplements that precedence independently. See decision #9: this is a
// single consistent choice per client session, not something decided per-pane or per-image-kind.
function resolveGpuRenderMode() {
  var override = getGpuRenderModeOverride();
  if (override != null) return override;
  return probeGpuTextureCapabilities().eligible;
}

// DICOM transfer syntaxes that discard pixel data at acquisition/storage time - lossy at the
// SOURCE, independent of how faithfully any downstream pipeline (GPU texture or server-side
// JPEG) transports what's left. Not exhaustive of every registered UID (deliberately - this
// drives a compact HUD indicator, not a legal/regulatory classification), but covers the
// transfer syntaxes actually seen in clinical DICOM: JPEG Baseline/Extended, JPEG-LS near-
// lossless, JPEG 2000 lossy variants, the MPEG-2/MPEG-4/HEVC video codecs, and lossy HTJ2K.
// Everything NOT in this set (uncompressed VR, RLE, JPEG Lossless, JPEG-LS Lossless, JPEG 2000
// Lossless, lossless HTJ2K) is treated as lossless by omission.
var LOSSY_TRANSFER_SYNTAX_UIDS = new Set([
  "1.2.840.10008.1.2.4.50", // JPEG Baseline (Process 1)
  "1.2.840.10008.1.2.4.51", // JPEG Extended (Process 2 & 4)
  "1.2.840.10008.1.2.4.81", // JPEG-LS Near-lossless
  "1.2.840.10008.1.2.4.91", // JPEG 2000 (lossy)
  "1.2.840.10008.1.2.4.93", // JPEG 2000 Part 2 Multi-component (lossy)
  "1.2.840.10008.1.2.4.100", // MPEG2 Main Profile / Main Level
  "1.2.840.10008.1.2.4.101", // MPEG2 Main Profile / High Level
  "1.2.840.10008.1.2.4.102", // MPEG-4 AVC/H.264 High Profile
  "1.2.840.10008.1.2.4.103", // MPEG-4 AVC/H.264 BD-compatible High Profile
  "1.2.840.10008.1.2.4.104", // MPEG-4 AVC/H.264 High Profile for 2D Video
  "1.2.840.10008.1.2.4.105", // MPEG-4 AVC/H.264 High Profile for 3D Video
  "1.2.840.10008.1.2.4.106", // MPEG-4 AVC/H.264 Stereo High Profile
  "1.2.840.10008.1.2.4.107", // HEVC/H.265 Main Profile
  "1.2.840.10008.1.2.4.108", // HEVC/H.265 Main 10 Profile
  "1.2.840.10008.1.2.4.203", // High-Throughput JPEG 2000 (lossy)
]);

function isLossyTransferSyntax(transferSyntaxUid) {
  return LOSSY_TRANSFER_SYNTAX_UIDS.has(String(transferSyntaxUid || "").trim());
}

// The one lossy transfer syntax a browser can decode natively (a single JPEG fragment per frame,
// no temporal/inter-frame prediction) - the server can serve its original bytes untouched instead
// of decoding and re-encoding a fresh JPEG (see study-service.js's renderInstance passthrough
// path). Every other lossy transfer syntax below still needs a real decode somewhere.
var JPEG_BASELINE_TRANSFER_SYNTAX_UID = "1.2.840.10008.1.2.4.50";

// Tooltip-only human-readable names for LOSSY_TRANSFER_SYNTAX_UIDS above, copied from that set's
// own inline comments - NOT a general DICOM UID dictionary (dcmnorm-dictionary/src/uids.rs has
// one, but it's Rust-only and not worth a new client/server round trip just for HUD text). Keep
// this in sync with LOSSY_TRANSFER_SYNTAX_UIDS by hand - both live in the same file/section.
var LOSSY_TRANSFER_SYNTAX_DESCRIPTIONS = {
  "1.2.840.10008.1.2.4.50": "JPEG Baseline (Process 1)",
  "1.2.840.10008.1.2.4.51": "JPEG Extended (Process 2 & 4)",
  "1.2.840.10008.1.2.4.81": "JPEG-LS Near-lossless",
  "1.2.840.10008.1.2.4.91": "JPEG 2000 (lossy)",
  "1.2.840.10008.1.2.4.93": "JPEG 2000 Part 2 Multi-component (lossy)",
  "1.2.840.10008.1.2.4.100": "MPEG2 Main Profile / Main Level",
  "1.2.840.10008.1.2.4.101": "MPEG2 Main Profile / High Level",
  "1.2.840.10008.1.2.4.102": "MPEG-4 AVC/H.264 High Profile",
  "1.2.840.10008.1.2.4.103": "MPEG-4 AVC/H.264 BD-compatible High Profile",
  "1.2.840.10008.1.2.4.104": "MPEG-4 AVC/H.264 High Profile for 2D Video",
  "1.2.840.10008.1.2.4.105": "MPEG-4 AVC/H.264 High Profile for 3D Video",
  "1.2.840.10008.1.2.4.106": "MPEG-4 AVC/H.264 Stereo High Profile",
  "1.2.840.10008.1.2.4.107": "HEVC/H.265 Main Profile",
  "1.2.840.10008.1.2.4.108": "HEVC/H.265 Main 10 Profile",
  "1.2.840.10008.1.2.4.203": "High-Throughput JPEG 2000 (lossy)",
};

function describeTransferSyntax(uid) {
  const normalized = String(uid || "").trim();
  return LOSSY_TRANSFER_SYNTAX_DESCRIPTIONS[normalized] || normalized || "unknown";
}

// Combines every lossy/lossless signal the viewer has into the one compact HUD status a
// radiologist actually needs (see decision #10) - checked in priority order, most-lossy first,
// since e.g. a lossy SOURCE stays lossy regardless of how faithfully the texture pipeline
// transports what's left of it. `mode` is "client" (GPU texture path) or "server" (fallback
// per-frame JPEG path, always lossy/8-bit by construction - see studies.mprReformat/
// studies.render). Returns { label, detail, className, title } for direct HUD rendering.
// Badge text is intentionally a small fixed set of short, constant-length-ish tokens (not
// free-form prose) so the HUD badge can use a fixed CSS width - it sits in a right-anchored
// corner, and text-length-driven resizing was visibly distracting during rapid updates (e.g.
// scrolling through a slice stack). The pipeline prefix (GPU/SRV) disambiguates the one case
// where quality alone doesn't say which path rendered it: a lossy-source image reads "LOSSY" on
// both pipelines, since neither can recover detail already discarded at the source.
function classifyDisplayQuality({ mode, lossless, downsampled, sourceIsLossy, sourceTransferSyntaxUid, passthrough }) {
  // const pipeline = mode === "server" ? "SRV" : "GPU";
  // Normalized/carried through on every returned object below - lets a caller (e.g.
  // ViewportController.isWindowLevelToolAvailable, which gates interactive W/L on NOT being
  // server mode - a per-tick studies.render round trip is too slow to drag) branch on the same
  // mode this function itself already resolved, instead of re-deriving it or matching display text.
  const resolvedMode = mode === "server" ? "server" : "client";
  // Checked BEFORE the mode branch (unlike before, when mode==="server" returned unconditionally
  // without ever looking at sourceIsLossy) - a lossy SOURCE stays lossy no matter which pipeline
  // rendered it, so both the server-JPEG path and the GPU-texture path must show the same "can
  // never be better" badge instead of the server path always claiming a generic reducible
  // "8-BIT" quality that a lossless-source image would eventually still upgrade past.
  if (sourceIsLossy) {
    return {
      text: `LOSSY (SRC)`,
      className: "hud-quality-lossy",
      title: passthrough
        ? `Native ${describeTransferSyntax(sourceTransferSyntaxUid)} - delivered unmodified at full source resolution, no server-side decode/re-encode`
        : `Source transfer syntax: ${describeTransferSyntax(sourceTransferSyntaxUid)} (lossy)`,
      mode: resolvedMode,
      // finalQuality (all branches): nothing better will ever replace what's on screen - viewer
      // metrics' "first lossless" milestone. A lossy source is final once it's shown without a
      // server re-encode (GPU texture or byte-for-byte passthrough).
      finalQuality: resolvedMode === "client" || !!passthrough,
    };
  }
  if (mode === "server") {
    return {
      text: `LOSSY (8-BIT)`,
      className: "hud-quality-lossy",
      title: "8-bit windowed JPEG",
      mode: resolvedMode,
      finalQuality: false,
    };
  }
  if (!lossless) {
    return {
      text: `LOSSY (QUANT)`,
      className: "hud-quality-lossy",
      title: "Bounded-error quantization (non-integer source values)",
      mode: resolvedMode,
      finalQuality: true,
    };
  }
  if (downsampled) {
    return {
      text: `LOSSLESS (LO-RES)`,
      className: "hud-quality-lossless",
      title: "Lossless, reduced resolution (progressive load or capability-clamped)",
      mode: resolvedMode,
      finalQuality: false,
    };
  }
  return {
    text: `LOSSLESS`,
    className: "hud-quality-lossless",
    title: "Lossless, full resolution",
    mode: resolvedMode,
    finalQuality: true,
  };
}

function preventDefault(e) {
  e = e || window.event;
  if (e.preventDefault) {
    e.preventDefault();
  }
  e.returnValue = false;
}

// TODO: How can we share this between node and web code?
function getJSONDiff(orig, mod) {
  var diff = JSON.stringify(orig) !== JSON.stringify(mod);
  if (!diff) {
    return null;
  }
  var ret = {};
  for (var tag in orig) {
    if (orig[tag] !== mod[tag]) {
      ret[tag] = mod[tag];
    }
  }
  return ret;
}

function verifyAllRequired(elem) {
  var res = true;
  resetAlerts(elem);
  $(elem)
    .find("input, textarea, select")
    .not(":input[type=button], :input[type=submit], :input[type=reset]")
    .each(function (k, v) {
      var value = getInputValue(v);
      if (v.required && (value === undefined || value === null || value === "")) {
        $(v).addClass("alert-danger");
        res = false;
      }
    });
  if (!res) {
    // Not the words a previous failed save left in it (showValidationError).
    $(elem).find(".alert-error-message").html("<strong>Error</strong> - Please correct the invalid input.").removeClass("hidden");
  }
  return res;
}

function getInputValue(elem) {
  var datatype = $(elem).attr("data-type");
  var value = $(elem).val();
  switch (datatype) {
    case "boolean":
      return elem.checked;
    case "integer":
      var val = parseInt(value);
      return isNaN(val) ? undefined : val;
    case "optional":
      // An optional text/select field: empty means "leave the key out" (e.g. a select whose
      // default option has value '').
      return value === "" || value === null ? undefined : value;
    case "username":
      var matches = value.match(/^([a-zA-Z0-9]{8})[\\|\/]([0-9a-zA-Z_]{2,32})/);
      if (!Array.isArray(matches) || matches.length < 2) {
        return null;
      }
      return {
        organization: matches[1],
        username: matches[2],
      };
    case "password":
      if (/^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[_!@#\$%\^&\*\(\)])(?=.{8,})/.test(value)) {
        return value;
      }
      return null;
    case "json":
      try {
        if (value === "") {
          return null;
        }
        return JSON.parse(value);
      } catch (e) {
        console.log(e);
        return undefined;
      }
    default:
      return value;
  }
}

function serializeElement(elem) {
  var o = {};
  $(elem)
    .find("input, textarea, select")
    .not(":input[type=button], :input[type=submit], :input[type=reset]")
    .each(function (k, v) {
      if (v.name) {
        var value = getInputValue(v);
        if (value !== null && value !== undefined) {
          setDeepValue(o, v.name, value);
        }
      }
    });
  return o;
}

function setDeepValue(root, path, value) {
  var nodes = path.split(".");
  while (nodes.length) {
    var key = nodes.shift();
    if (nodes.length) {
      if (!root.hasOwnProperty(key)) {
        root[key] = {};
      }
      root = root[key];
    } else {
      root[key] = value;
    }
  }
}

function resetAlerts(elem) {
  $(elem).find(".alert-error-message").addClass("hidden");
  $(elem).find(".alert-success-message").addClass("hidden");
  $(elem)
    .find("input[required]")
    .each(function (k, v) {
      $(v).removeClass("alert-danger");
    });
}

// ---- Trial banner --------------------------------------------------------------------------
// A trial account (api-server's GET /account, see docs/self-service-signup.md) gets a slim bar
// under the portal navbar with the days left and storage used; a red one when ingest is paused.
// A paid account (or any error) shows nothing.
var TRIAL_SUPPORT_EMAIL = "support@safebridge.io";

function formatTrialBytes(bytes) {
  var gb = bytes / Math.pow(1024, 3);
  if (gb >= 100) return Math.round(gb) + " GB";
  if (gb >= 0.1 || bytes === 0) return gb.toFixed(1).replace(/\.0$/, "") + " GB";
  return Math.max(1, Math.round(bytes / (1024 * 1024))) + " MB";
}

// Pure: the account document -> {blocked, text} or null (nothing to show).
function describeTrialBanner(account) {
  if (!account || account.plan !== "trial" || !account.trial) return null;
  var trial = account.trial;
  var limit = Number(trial.storageLimitBytes) || 0;
  if (account.ingest && account.ingest.blocked) {
    var reasons = { storage_limit: "storage limit reached", trial_ended: "trial ended", trial_expired: "trial ended" };
    var reason = reasons[account.ingest.reason] || "trial limit reached";
    return {
      blocked: true,
      text: "New data is paused: " + reason + ". Viewing still works. Contact ",
      linkText: TRIAL_SUPPORT_EMAIL,
      linkHref: "mailto:" + TRIAL_SUPPORT_EMAIL + "?subject=" + encodeURIComponent("Convert my SafeBridge trial to a paid account"),
      suffix: " to convert to a paid account.",
    };
  }
  var days = Math.max(0, Number(trial.daysLeft) || 0);
  var usage =
    account.usage && typeof account.usage.bytes === "number"
      ? formatTrialBytes(account.usage.bytes) + " of " + formatTrialBytes(limit) + " used"
      : "usage not measured yet";
  return {
    blocked: false,
    text: "Trial: " + days + (days === 1 ? " day" : " days") + " left · " + usage,
  };
}

function renderTrialBanner(account) {
  var info = describeTrialBanner(account);
  var existing = document.getElementById("trial-banner");
  if (existing) existing.remove();
  document.body.classList.remove("has-trial-banner");
  if (!info) return;
  var bar = document.createElement("div");
  bar.id = "trial-banner";
  bar.className = "trial-banner" + (info.blocked ? " trial-banner-blocked" : "");
  bar.setAttribute("role", info.blocked ? "alert" : "status");
  bar.appendChild(document.createTextNode(info.text));
  if (info.linkHref) {
    var a = document.createElement("a");
    a.href = info.linkHref;
    a.textContent = info.linkText;
    bar.appendChild(a);
    bar.appendChild(document.createTextNode(info.suffix));
  }
  document.body.appendChild(bar);
  document.body.classList.add("has-trial-banner");
}

// ---- Permissions (RBAC, #800; docs/diagnostic-reporting.md 8.5) ----
// GET /config/client `Permissions` is the signed-in user's effective permission ids. The portal only uses it to hide
// what the user cannot do: the API refuses the request anyway (403), so hiding is never a security boundary.
// An older API sends no `Permissions`, only `Admin`: an admin then holds everything, anyone else what every signed-in
// user could do before roles (shared-server/core/permissions.js LEGACY_USER).
var LEGACY_NON_ADMIN_PERMISSIONS = [
  "study.view", "study.download", "study.share", "study.send", "study.upload",
  "worklist.claim", "worklist.mark_read", "worklist.hold", "worklist.notes",
  "peer.review", "report.view", "ops.edge_status",
];

// `cfg` defaults to the page's global `clientConfig` (pages that keep it in a local pass it).
function hasPerm(perm, cfg) {
  var c = cfg !== undefined ? cfg : typeof window !== "undefined" ? window.clientConfig : undefined;
  if (!c || typeof perm !== "string") return false;
  if (Array.isArray(c.Permissions)) return c.Permissions.indexOf(perm) >= 0;
  if (c.Admin) return true;
  return LEGACY_NON_ADMIN_PERMISSIONS.indexOf(perm) >= 0;
}

// Any of `perms` (an array, or a space-separated string as in data-perm="ops.tasks org.admin").
function hasAnyPerm(perms, cfg) {
  var list = Array.isArray(perms) ? perms : String(perms || "").split(/\s+/).filter(Boolean);
  return list.some(function (p) { return hasPerm(p, cfg); });
}

// Hides (Bootstrap's `hidden` class) every element under `root` whose data-perm lists no permission the user holds,
// and shows the ones that do. A container marked data-perm-any-child (e.g. the Admin menu) is hidden when every
// data-perm child of it is hidden. Returns the number of elements hidden.
function applyPermissionVisibility(root, cfg) {
  root = root || (typeof document !== "undefined" ? document : null);
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  var hidden = 0;
  Array.prototype.forEach.call(root.querySelectorAll("[data-perm]"), function (el) {
    var ok = hasAnyPerm(el.getAttribute("data-perm"), cfg);
    el.classList.toggle("hidden", !ok);
    if (!ok) hidden++;
  });
  var containers = Array.prototype.slice.call(root.querySelectorAll("[data-perm-any-child]"));
  // The root itself may be the container (applyPermissionVisibility(document.getElementById("nav-admin"))).
  if (typeof root.hasAttribute === "function" && root.hasAttribute("data-perm-any-child")) containers.push(root);
  containers.forEach(function (el) {
    var kids = el.querySelectorAll("[data-perm]");
    var any = Array.prototype.some.call(kids, function (k) { return !k.classList.contains("hidden"); });
    el.classList.toggle("hidden", !any);
  });
  return hidden;
}

// Pages that must not get the banner: the viewer lays out against the full viewport height.
function trialBannerAllowedHere() {
  var path = window.location.pathname;
  if (path.indexOf("/portal/") === -1) return false;
  return !/\/viewer\.html$/.test(path);
}

async function initTrialBanner() {
  try {
    if (!trialBannerAllowedHere()) return;
    var token = getStoredBearerToken();
    if (!token) return;
    var response = await fetch(getApiHost() + "/account", {
      headers: { Authorization: "Bearer " + token },
    });
    if (!response.ok) return;
    renderTrialBanner(await response.json());
  } catch (e) {
    // Fail silently: the banner is informational only.
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // 'load', not DOMContentLoaded: a fresh Google login's token is only moved from the URL
  // fragment into storage by the page's own initAccessTokenCheck() during ready handlers.
  window.addEventListener("load", initTrialBanner);
}

// Node tests (test/users-panel.test.js) load this file for the permission helpers.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { hasPerm: hasPerm, hasAnyPerm: hasAnyPerm, applyPermissionVisibility: applyPermissionVisibility };
}
