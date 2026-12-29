// An open DICOMweb server on the start screen: one that asks for no sign-in. api.js: what is asked of it; study.js: a study of it; panel.js: the search.
import "../../viewer/i18n.js";
import { renderSearch, renderServers } from "./panel.js";
import { serverOf } from "./study.js";

export { dicomwebStudy } from "./study.js";

/**
 * A source for `startScreen.sources`. url: the server's address, up to "/studies"; without it the reader types one. name: what the server is called. id, label,
 * title, icon: the source's.
 */
export function dicomweb({ id = "dicomweb", label, title, icon = "search", name, url, retryMs } = {}) {
  const { t } = globalThis.DVI18n;
  const server = url === undefined ? null : serverOf({ url, name, retryMs });
  return {
    id,
    get label() {
      return label || (server ? t("Search the {archive}...", { archive: server.name }) : t("Search a DICOMweb server..."));
    },
    title: title || (server ? server.name : "DICOMweb"),
    icon,
    render: (panel, ctx) => (server ? renderSearch(panel, ctx, server) : renderServers(panel, ctx, { retryMs })),
  };
}
