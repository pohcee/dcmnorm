// The Imaging Data Commons on the start screen: a public archive of cancer images. api.js: what it has; study.js: a study of it; panel.js: the search.
import "../../viewer/i18n.js";
import { API } from "./api.js";
import { DICOMWEB } from "./frames.js";
import { NAME, connect, idcStudy } from "./study.js";
import { renderSearch } from "./panel.js";

export { idcStudy };
export { playRead } from "./reads.js";
export { askedOf } from "./address.js";

const only = (name, given) => {
  if (given === undefined) return null;
  if (!Array.isArray(given) || !given.length || given.some((one) => typeof one !== "string" || !one)) throw new TypeError(`idc: ${name} is a list of names`);
  return [...given];
};

/**
 * A source for `startScreen.sources`. collections, modalities: only those (IDC's ids: "nlst"; "CT"). label: the button's text. api: another address of its API
 * (a host's own proxy). dicomweb: another address of its DICOMweb service, for the tiles of slides; null: they come from the buckets, slowly.
 * reads: true: over the search are studies on which a reading protocol plays by itself (reads.js).
 * onOpened({studyUid, series, read}): a study of the panel is open (series: null, or the one it was asked for by; read: the protocol that plays, or null), for a page that gives it an address. retryMs: the pauses before a request that failed is sent again.
 */
export function idc({ collections, modalities, label, api = API, dicomweb = DICOMWEB, onOpened, retryMs, reads = false } = {}) {
  if (onOpened !== undefined && typeof onOpened !== "function") throw new TypeError("idc: onOpened is a function");
  const given = { api, dicomweb, retryMs, onOpened, reads: !!reads, collections: only("collections", collections), modalities: only("modalities", modalities) };
  return {
    id: "idc",
    get label() {
      return label || NAME;
    },
    get about() {
      return globalThis.DVI18n.t("Public cancer images");
    },
    title: NAME,
    icon: "search",
    render: (panel, ctx) => renderSearch(panel, ctx, given),
  };
}
idc.connect = connect;
