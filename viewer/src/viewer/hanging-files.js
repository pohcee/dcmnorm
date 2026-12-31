/**
 * Hanging protocols as DICOM Hanging Protocol files (src/core/objects/hanging-protocol.js), to take to another computer or
 * viewer and back.
 *
 *   toFile(protocol)            -> Promise of { name, bytes }
 *   fromFile(bytes)             -> Promise of { protocol, notes }: notes, for the reader, of what the file asks for and
 *                                  isn't used. Rejects with an Error whose code is "not-a-protocol" or "no-panes"
 *   forStore(store, protocol)   -> { protocol, notes }: without the members that the store doesn't take (its `accepts`), which would
 *                                  refuse the whole protocol; a note says which are left out
 *   keep(store, read, scope)    -> Promise of { protocol, notes }: saved, under a name that is free
 *   download({ name, bytes, type? })
 *
 * Global `DVHangingFiles` (classic script); module.exports for node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVHangingFiles = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const MOST_BYTES = 16 * 1024 * 1024; // rules only: no protocol comes near

  function noteText({ code, pane, what }) {
    const said = {
      rule: () => t("the rule on {what} isn't used", { what }),
      shown: () => t("shown without {what}", { what }),
      sort: () => t("the order by {what} isn't used", { what }),
      box: () => t("one image at a time, not {what}", { what }),
      study: () => t("left empty, since it is for a third study"),
      layout: () => t("The places on the screen were fitted to the nearest layout."),
      panes: () => t("{what} of its images have no pane: there are too many.", { what }),
      steps: () => t("Only the first of its {what} steps is used.", { what }),
      prior: () => t("The other study is the most recent prior that fits, not the one at the distance the file asks for."),
      links: () => t("Only the first three groups of panes that scroll together are linked."),
    }[code]();
    if (pane) return t("Pane {n}: {what}.", { n: pane, what: said });
    return code === "rule" ? t("For the whole protocol: {what}.", { what: said }) : said;
  }

  const objects = async () => {
    await DVObjects.initObjects(); // eslint-disable-line no-undef
    return DVObjects; // eslint-disable-line no-undef
  };

  async function toFile(protocol) {
    const { buildHangingProtocol, encodeObject } = await objects();
    const { bytes } = encodeObject(buildHangingProtocol(protocol, { rules: DV.hangingRules }));
    // eslint-disable-next-line no-control-regex
    const name = String(protocol.name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 100) || "protocol";
    return { name: `${name}.dcm`, bytes };
  }

  async function fromFile(bytes) {
    const { parseHangingProtocol, readDataset } = await objects();
    let dataset = {};
    try {
      if (bytes.length <= MOST_BYTES) dataset = readDataset(bytes);
    } catch (error) {
      console.warn("[hanging] the file could not be read as DICOM:", error); // refused below, as any other file
    }
    const { protocol, notes } = parseHangingProtocol(dataset, { rules: DV.hangingRules });
    return { protocol, notes: notes.map(noteText) };
  }

  const NEWER = { emptyPanes: () => t("Keep empty panes"), priors: () => t("Prior studies") };
  function forStore(store, protocol) {
    const left = Object.keys(NEWER).filter((key) => protocol[key] !== undefined && !(Array.isArray(store.accepts) && store.accepts.includes(key)));
    return {
      protocol: Object.fromEntries(Object.entries(protocol).filter(([key]) => !left.includes(key))),
      notes: left.map((key) => t("\"{what}\" is left out: it can't be stored where your protocols are kept.", { what: NEWER[key]() })),
    };
  }

  async function keep(store, { protocol, notes }, scope = "personal") {
    const taken = store.list().map((held) => held.name);
    let { name } = protocol;
    for (let n = 2; taken.includes(name); n++) name = `${protocol.name} (${n})`;
    const fit = forStore(store, protocol);
    return { protocol: await store.save({ ...fit.protocol, name, scope }), notes: [...notes, ...fit.notes] };
  }

  function download({ name, bytes, type = "application/dicom" }) {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const errorText = (error) => ({
    "not-a-protocol": () => t("This file is not a DICOM Hanging Protocol."),
    "no-panes": () => t("The protocol in this file shows no images."),
  }[error && error.code] || (() => null))();

  return { toFile, fromFile, forStore, keep, download, noteText, errorText };
});
