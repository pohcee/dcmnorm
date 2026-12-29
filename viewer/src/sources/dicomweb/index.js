// A DICOMweb server on the start screen, with or without a sign-in. api.js: what is asked of it; study.js: a study of it; panel.js: the search.
import "../../viewer/i18n.js";
import { renderSearch } from "./panel.js";
import { serverOf } from "./study.js";

export { dicomwebStudy } from "./study.js";

/**
 * A source for `startScreen.sources`. url: the server's address, up to "/studies". auth: the page's sign-in (../access.js); without it nothing is sent of one.
 * name: what the server is called. id, label, title, icon: the source's.
 */
export function dicomweb({ id = "dicomweb", label, title, icon = "search", name, url, auth, retryMs } = {}) {
  const server = serverOf({ url, auth, name, retryMs });
  return {
    id,
    get label() {
      return label || globalThis.DVI18n.t("Search the {archive}...", { archive: server.name });
    },
    title: title || server.name,
    icon,
    render: (panel, ctx) => renderSearch(panel, ctx, server),
  };
}
