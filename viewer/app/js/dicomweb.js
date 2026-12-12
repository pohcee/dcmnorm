// DICOMweb (QIDO-RS) client for the portal: study search against api-server's
// GET /dicomweb/studies, plus the adapters that turn the DICOM JSON answer back into the legacy
// worklist row shape (T<8hex> keys, _series/_instances/_archived/_completeness) the portal pages render.
//
// Plain global functions in the browser (loaded with <script src="../js/dicomweb.js">, after
// utils.js, which provides request()); also `module.exports` for node tests (test/dicomweb.test.js).
// Server semantics: src/api/sb-api/shared-server/studies/qido.js and api-server/docs/README.md.

(function (root) {
  "use strict";

  var PAGE_SIZE = 50;

  // Free-text terms need this many characters other than * and ? (the server rejects shorter
  // leading-wildcard terms, #570). Exact-match types (Modality) are exempt.
  var MIN_TEXT_SEARCH_CHARS = 3;

  // Indexer types the server matches exactly (uppercased) rather than as text.
  var EXACT_TYPES = { array: true, distinct: true };

  // Fallback when the caller has no indexer config: the stock tenant layout.
  var DEFAULT_TYPES = { T00080020: "date", T00100030: "date", T00080060: "array", T00080080: "distinct" };

  function typeOf(tag, indexed) {
    if (Array.isArray(indexed)) {
      for (var i = 0; i < indexed.length; i++) {
        if (indexed[i].tag === tag) return indexed[i].type || "text";
      }
    }
    return DEFAULT_TYPES[tag] || "text";
  }

  // Text values are matched as "contains" (what the worklist always did): wrap in * unless the user
  // typed wildcards themselves. (The server splits commas only for UI/CS attributes.)
  function textMatchValue(value) {
    var v = String(value).trim();
    return /[*?]/.test(v) ? v : "*" + v + "*";
  }

  // The worklist's date box holds YYYYMMDD or YYYYMMDD-YYYYMMDD (the range picker), but is also
  // typed into freehand. Returns the strict QIDO form (YYYY | YYYYMM | YYYYMMDD | A-B | A- | -B)
  // or null when it cannot be one. 2024-01-31 and 2024/01/31 (ISO / slash dates) are accepted.
  var STRICT_DATE = /^(?:\d{4}|\d{6}|\d{8})$|^(?:\d{4}|\d{6}|\d{8})?-(?:\d{4}|\d{6}|\d{8})?$/;
  function toQidoDate(value) {
    var s = String(value).trim().replace(/\s+/g, "");
    if (STRICT_DATE.test(s) && s !== "-") return s;
    var iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (iso) {
      var d = iso[1] + iso[2].padStart(2, "0") + iso[3].padStart(2, "0");
      return STRICT_DATE.test(d) ? d : null;
    }
    return null;
  }

  // The worklist's filter state -> QIDO query parameters.
  //   filter   { T<8hex>: value, _archive: "archived"|"pending" }  (what getSearchFilter() builds)
  //   sort     { T<8hex>: 1|-1 } or null
  //   indexed  clientConfig.Indexed ([{tag, type}]) to pick the matching style per tag
  // Returns { params: [[name, value], ...], errors: [message], tooShort: [tag] }; errors lists inputs
  // that cannot be sent (an incomplete or malformed date, a text term shorter than
  // MIN_TEXT_SEARCH_CHARS), in which case the caller should not search; tooShort holds the tags
  // (8 hex, uppercase) of the short text terms.
  function buildQidoParams(opts) {
    opts = opts || {};
    var filter = opts.filter || {};
    var params = [];
    var errors = [];
    var tooShort = [];
    Object.keys(filter).forEach(function (key) {
      var value = filter[key];
      if (value === undefined || value === null || String(value).trim() === "") return;
      if (key === "_archive") {
        params.push(["archivestatus", String(value)]);
        return;
      }
      var m = /^T([0-9A-Fa-f]{8})$/.exec(key);
      if (!m) return;
      var tag = m[1].toUpperCase();
      if (tag === "0020000D") {
        params.push([tag, String(value).trim()]);
        return;
      }
      var type = typeOf("T" + tag, opts.indexed);
      if (type === "date") {
        var date = toQidoDate(value);
        if (date === null) errors.push("Invalid date: " + value);
        else params.push([tag, date]);
      } else if (EXACT_TYPES[type]) {
        params.push([tag, String(value).trim()]);
      } else if (String(value).trim().replace(/[*?]/g, "").length < MIN_TEXT_SEARCH_CHARS) {
        errors.push("Type at least " + MIN_TEXT_SEARCH_CHARS + " characters to search " + tag);
        tooShort.push(tag);
      } else {
        params.push([tag, textMatchValue(value)]);
      }
    });

    var sort = opts.sort;
    if (sort) {
      var order = Object.keys(sort)
        .map(function (k) {
          var sm = /^T([0-9A-Fa-f]{8})$/.exec(k);
          return sm ? (sort[k] === -1 ? "-" : "") + sm[1].toUpperCase() : null;
        })
        .filter(Boolean);
      if (order.length) params.push(["orderby", order.join(",")]);
    }

    // Reading worklist (#385): rows of a saved list, and the X-Total-Count header.
    if (opts.worklist) params.push(["worklist", String(opts.worklist)]);
    if (opts.includeCount) params.push(["includecount", "true"]);

    params.push(["limit", String(opts.limit || PAGE_SIZE)]);
    params.push(["offset", String(opts.offset || 0)]);
    return { params: params, errors: errors, tooShort: tooShort };
  }

  function toQueryString(params) {
    return params
      .map(function (p) {
        return encodeURIComponent(p[0]) + "=" + encodeURIComponent(p[1]).replace(/%2A/g, "*");
      })
      .join("&");
  }

  function firstValue(el) {
    if (!el || !Array.isArray(el.Value) || !el.Value.length) return undefined;
    return el.Value[0];
  }

  function elementText(el) {
    if (!el || !Array.isArray(el.Value)) return "";
    return el.Value.map(function (v) {
      if (v && typeof v === "object") return v.Alphabetic !== undefined ? v.Alphabetic : "";
      return v === null || v === undefined ? "" : String(v);
    }).join("\\");
  }

  // One DICOM JSON study object -> the legacy worklist row. `_id` is the StudyInstanceUID, which
  // every /bucket/:identifier route accepts.
  function dicomJsonToStudyRow(obj) {
    var row = {};
    Object.keys(obj || {}).forEach(function (key) {
      if (!/^[0-9A-Fa-f]{8}$/.test(key)) return;
      var tag = key.toUpperCase();
      var el = obj[key];
      if (tag === "00080061") {
        // ModalitiesInStudy is the worklist's stored modality array.
        row.T00080060 = Array.isArray(el && el.Value) ? el.Value.map(String) : [];
      } else if (tag.slice(0, 4) !== "0099" && tag !== "00081190" && tag !== "00080056") {
        row["T" + tag] = elementText(el);
      }
    });
    var uid = firstValue(obj && obj["0020000D"]);
    row.T0020000D = uid === undefined ? "" : String(uid);
    row._id = row.T0020000D;
    row._series = Number(firstValue(obj && obj["00201206"])) || 0;
    row._instances = Number(firstValue(obj && obj["00201208"])) || 0;
    row._archived = Number(firstValue(obj && obj["00991001"])) || 0;
    row._archiveStatus = String(firstValue(obj && obj["00991002"]) || "");
    // Completeness against the source PACS (#713, docs/source-sync.md part 6): null = never compared.
    var syncState = firstValue(obj && obj["00991003"]);
    row._completeness = null;
    if (syncState !== undefined && syncState !== null && String(syncState).trim()) {
      row._completeness = { state: String(syncState).trim().toLowerCase() };
      var syncReason = firstValue(obj["00991004"]);
      if (syncReason !== undefined && syncReason !== null && String(syncReason).trim()) row._completeness.reason = String(syncReason).trim();
      var sourceInstances = firstValue(obj["00991005"]);
      if (sourceInstances !== undefined && sourceInstances !== null && sourceInstances !== "" && isFinite(Number(sourceInstances))) {
        row._completeness.sourceInstances = Number(sourceInstances);
      }
    }
    return row;
  }

  // GET /dicomweb/studies. `params` as from buildQidoParams (or an object of name -> value; an
  // array value repeats the parameter). Resolves to the array of DICOM JSON objects.
  // opts: { signal, request } (request defaults to utils.js's request()).
  async function qidoSearchStudies(params, opts) {
    opts = opts || {};
    var list = Array.isArray(params)
      ? params
      : Object.keys(params || {}).reduce(function (acc, k) {
          [].concat(params[k]).forEach(function (v) {
            acc.push([k, v]);
          });
          return acc;
        }, []);
    var send = opts.request || root.request;
    var config = { isApi: true, headers: { Accept: "application/dicom+json" } };
    if (opts.signal) config.signal = opts.signal;
    var data = await send("/dicomweb/studies?" + toQueryString(list), config);
    // request() only parses application/json, not application/dicom+json.
    if (typeof data === "string") data = data.trim() ? JSON.parse(data) : [];
    return Array.isArray(data) ? data : [];
  }

  // Convenience: search and map to legacy rows.
  async function qidoSearchStudyRows(params, opts) {
    return (await qidoSearchStudies(params, opts)).map(dicomJsonToStudyRow);
  }

  // Like qidoSearchStudies but also returns the X-Total-Count header (sent for includecount=true),
  // which request() discards. Resolves to { raw: [DICOM JSON], rows: [legacy rows], total: number|null }.
  // opts: { signal, fetch, baseUrl, token, path } (all default to the browser globals / utils.js).
  async function qidoSearchStudyPage(params, opts) {
    opts = opts || {};
    var list = Array.isArray(params) ? params : Object.keys(params || {}).map(function (k) { return [k, params[k]]; });
    var doFetch = opts.fetch || root.fetch.bind(root);
    var base = opts.baseUrl !== undefined ? opts.baseUrl : root.getApiHost();
    var token = opts.token !== undefined ? opts.token : typeof root.getStoredBearerToken === "function" ? root.getStoredBearerToken() : null;
    var headers = { Accept: "application/dicom+json" };
    if (token) headers.Authorization = "Bearer " + token;
    var init = { method: "GET", headers: headers, cache: "no-store" };
    if (opts.signal) init.signal = opts.signal;
    // opts.path: another endpoint with the same row format (reading-group lists:
    // /reading/groups/:g/worklists/:id/studies).
    var res = await doFetch(base + (opts.path || "/dicomweb/studies") + "?" + toQueryString(list), init);
    if (res.status === 204) return { raw: [], rows: [], total: 0 };
    if (!res.ok) {
      if (res.status === 401 && typeof root.removeAccessToken === "function") root.removeAccessToken();
      var text = "";
      try { text = await res.text(); } catch (e) { /* ignore */ }
      var msg = text;
      try { var j = JSON.parse(text); if (j && j.error) msg = j.error; } catch (e) { /* not JSON */ }
      var err = new Error(msg || "Request failed with status " + res.status);
      err.status = res.status;
      throw err;
    }
    var text2 = await res.text();
    var raw = text2.trim() ? JSON.parse(text2) : [];
    if (!Array.isArray(raw)) raw = [];
    var totalHeader = res.headers && res.headers.get ? res.headers.get("X-Total-Count") : null;
    var total = totalHeader === null || totalHeader === undefined || totalHeader === "" ? null : Number(totalHeader);
    return { raw: raw, rows: raw.map(dicomJsonToStudyRow), total: Number.isFinite(total) ? total : null };
  }

  var api = {
    qidoSearchStudyPage: qidoSearchStudyPage,
    QIDO_PAGE_SIZE: PAGE_SIZE,
    MIN_TEXT_SEARCH_CHARS: MIN_TEXT_SEARCH_CHARS,
    buildQidoParams: buildQidoParams,
    toQueryString: toQueryString,
    toQidoDate: toQidoDate,
    textMatchValue: textMatchValue,
    dicomJsonToStudyRow: dicomJsonToStudyRow,
    qidoSearchStudies: qidoSearchStudies,
    qidoSearchStudyRows: qidoSearchStudyRows,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  Object.keys(api).forEach(function (k) {
    if (typeof window !== "undefined") window[k] = api[k];
  });
})(typeof window !== "undefined" ? window : globalThis);
