/**
 * The reader's settings and own hanging protocols as one JSON file, to have them on another computer.
 *
 *   make(store)        -> Promise of the file's content (SettingsFile in types/contract.d.ts)
 *   read(given)        -> it, checked: an object or its text. Throws an Error whose code is "not-settings" or "newer-settings"
 *   take(given, store) -> Promise of { settings, protocols, skipped, notes }: what was used of it, a line for each thing that wasn't,
 *                         and what the reader should know of the rest
 *   menu({ store, setStatus }) -> { close() }: the two lines of the Info menu
 *
 * store: the reader's protocols (hanging-protocol-client.js). The settings are DV.viewerConfig's (src/config/settings.js).
 * Never in it: the reader's name, saved states, drafts, or anything else of a patient.
 *
 * Global `DVSettingsFile` (classic script); module.exports for node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVSettingsFile = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const $ = DV.$;
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const TYPE = "dcmnorm-viewer-settings";
  const VERSION = 1;
  const MOST_BYTES = 4 * 1024 * 1024;
  const MOST_PROTOCOLS = 200; // each is checked, compared and stored by itself
  const MOST_SAID = 20;
  // Of a protocol: what the reader made of it. Its id, version and place are the store's.
  const MEMBERS = ["name", "enabled", "auto", "match", "studies", "layout", "link", "panes", "screens", "fold", "emptyPanes", "priors"];

  const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
  const contentOf = (protocol) => Object.fromEntries(MEMBERS.filter((key) => protocol[key] !== undefined).map((key) => [key, protocol[key]]));
  // The same rules, in whatever order a server gives the members back.
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  };
  const rulesOf = ({ name, ...rest }) => JSON.stringify(sorted({ enabled: true, auto: true, link: false, match: {}, ...contentOf(rest) }));
  const mineOf = (store) => store.list().filter((p) => p && p.scope === "personal");

  // readings: the reader's reading protocols (src/reading/session.js), or null.
  async function make(store, readings = null) {
    const settings = await DV.viewerConfig.settings();
    await store.refresh(); // the list may be on its way still; without it there is no file rather than one that lacks them
    if (readings && readings.ready) await readings.ready();
    const mine = readings ? readings.list().filter((one) => one.scope === "personal").map(({ id }) => readings.export(id)) : [];
    return { type: TYPE, version: VERSION, settings, protocols: structuredClone(mineOf(store).map(contentOf)), ...(mine.length ? { readings: mine } : {}) };
  }

  const refuse = (code) => {
    throw Object.assign(new Error(code === "newer-settings" ? "the settings are of a newer viewer" : "these are no settings of this viewer"), { code });
  };
  function read(given) {
    let file = given;
    if (typeof given === "string") {
      try {
        file = JSON.parse(given);
      } catch {
        refuse("not-settings");
      }
    }
    if (!isObject(file) || file.type !== TYPE || !Number.isInteger(file.version) || file.version < 1) refuse("not-settings");
    if (file.version > VERSION) refuse("newer-settings");
    return { settings: isObject(file.settings) ? file.settings : {}, protocols: Array.isArray(file.protocols) ? file.protocols : [], readings: Array.isArray(file.readings) ? file.readings : [] };
  }

  // One file after the other: what the first brings is there when the second is compared with it.
  const taking = new WeakMap(); // store -> the last one's end
  function take(given, store, readings = null) {
    const run = (taking.get(store) || Promise.resolve()).then(() => takeNow(given, store, readings));
    taking.set(store, run.catch(() => {}));
    return run;
  }

  // The new ones in the file's order before the reader's others: their order breaks ties, and a host puts a new one where it likes.
  async function arrange(store, added) {
    const now = mineOf(store).map((p) => p.id);
    const first = added.map((p) => p.id).filter((id) => now.includes(id));
    const wanted = [...first, ...now.filter((id) => !first.includes(id))];
    if (wanted.some((id, i) => id !== now[i])) await store.reorder("personal", wanted);
  }
  function errorsOf(protocol) {
    try {
      return DV.viewerConfig.protocolErrors(protocol);
    } catch (error) {
      return [error && error.message ? error.message : String(error)];
    }
  }

  async function takeNow(given, store, readings) {
    const file = read(given);
    const skipped = [];
    const { used, unused, rules } = await DV.viewerConfig.putSettings(file.settings);
    if (used.includes("sidebarTab") && typeof DVFindingsPanel !== "undefined") DVFindingsPanel.settingsTaken(); // eslint-disable-line no-undef
    for (const name of unused) skipped.push(t("The setting {name} can't be used.", { name: name.slice(0, 100) }));
    for (const why of rules ? rules.problems : []) skipped.push(t("Text on the images: {why}", { why: why.slice(0, 300) }));
    const notes = [];
    if (rules && rules.changed) notes.push(tn("{n} rule for the text on the images was added or changed.", "{n} rules for the text on the images were added or changed.", rules.changed));
    if (rules && rules.isOff) notes.push(t("The viewer's own text on the images is switched off by this file."));
    if (file.protocols.length > MOST_PROTOCOLS) skipped.push(t("Only the first {n} hanging protocols of the file are used.", { n: MOST_PROTOCOLS }));
    const there = new Set(mineOf(store).map(rulesOf));
    const protocols = [];
    // The last one first: most stores put a new one at the top.
    for (const listed of file.protocols.slice(0, MOST_PROTOCOLS).reverse()) {
      const asGiven = isObject(listed) ? contentOf(listed) : {};
      const name = typeof asGiven.name === "string" && asGiven.name.trim() ? asGiven.name.slice(0, 200) : t("without a name");
      const errors = errorsOf(asGiven);
      if (errors.length) {
        skipped.push(t("The protocol {name} can't be used: {why}", { name, why: errors.slice(0, 3).join("; ") }));
        continue;
      }
      const { protocol, notes: left } = DVHangingFiles.forStore(store, asGiven); // eslint-disable-line no-undef
      if (there.has(rulesOf(protocol))) continue; // there already, perhaps under another name
      try {
        protocols.unshift((await DVHangingFiles.keep(store, { protocol, notes: [] })).protocol); // eslint-disable-line no-undef
        there.add(rulesOf(protocol));
        notes.push(...left.map((why) => `${name}: ${why}`));
      } catch (error) {
        skipped.push(t("The protocol {name} was not saved: {why}", { name, why: DVHangingProtocols.errorMessage(error) })); // eslint-disable-line no-undef
      }
    }
    if (protocols.length) {
      await arrange(store, protocols).catch((error) => console.warn("[viewer] the imported protocols could not be put in their order:", error && error.message ? error.message : error));
    }
    let added = 0;
    if (readings) {
      if (readings.ready) await readings.ready();
      const have = new Set(readings.list().map(({ id }) => JSON.stringify(sorted(readings.export(id)))));
      for (const one of file.readings.slice(0, MOST_PROTOCOLS).reverse()) {
        if (have.has(JSON.stringify(sorted(one)))) continue;
        try {
          await readings.import(one);
          have.add(JSON.stringify(sorted(one)));
          added += 1;
        } catch (error) {
          const name = isObject(one) && typeof one.name === "string" && one.name.trim() ? one.name.slice(0, 200) : t("without a name");
          skipped.push(t("The reading protocol {name} can't be used: {why}", { name, why: ((error && error.errors) || [error && error.message]).slice(0, 3).join("; ").slice(0, 300) }));
        }
      }
    }
    if (added) notes.push(tn("{n} reading protocol was added.", "{n} reading protocols were added.", added));
    return { settings: used, protocols, skipped, notes, ...(added ? { readings: added } : {}) };
  }

  function said({ settings, protocols, skipped, notes = [], readings = 0 }) {
    const parts = [];
    if (settings.length || protocols.length || readings) parts.push(t("Your settings were imported."));
    else if (!skipped.length) parts.push(t("You have these settings already."));
    if (protocols.length) parts.push(tn("{n} hanging protocol was added.", "{n} hanging protocols were added.", protocols.length));
    const more = skipped.length - MOST_SAID;
    return [...parts, ...notes, ...skipped.slice(0, MOST_SAID), ...(more > 0 ? [t("And {n} more.", { n: more })] : [])].join(" ");
  }
  const errorText = (error) => ({
    "not-settings": () => t("This file has no settings of this viewer."),
    "newer-settings": () => t("These settings are of a newer version of the viewer."),
  }[error && error.code] || (() => t("That did not work. Try again.")))();

  function menu({ store, readings = () => null, setStatus }) {
    const $export = $("#btn-settings-export");
    const $import = $("#btn-settings-import");
    const $file = $("<input type='file' id='settings-import-file' accept='.json,application/json'>").css("display", "none").insertAfter($import);
    let closed = false;
    const say = (text) => closed || setStatus(text);
    $export.on("click.settings", async (event) => {
      event.preventDefault();
      try {
        const text = JSON.stringify(await make(store, readings()), null, 2);
        if (closed) return;
        const name = "viewer-settings.json";
        DVHangingFiles.download({ name, bytes: text, type: "application/json" }); // eslint-disable-line no-undef
        say(t("Your settings were exported: {name}", { name }));
      } catch (error) {
        console.warn("[viewer] the settings could not be exported:", error && error.message ? error.message : error);
        say(errorText(error));
      }
    });
    $import.on("click.settings", (event) => {
      event.preventDefault();
      $file[0].click();
    });
    $file.on("click", (event) => event.stopPropagation()); // the menu's line is not clicked again
    $file.on("change", async () => {
      const [file] = $file[0].files;
      $file.val("");
      if (!file) return;
      try {
        if (file.size > MOST_BYTES) refuse("not-settings");
        const text = await file.text();
        if (!closed) say(said(await take(text, store, readings())));
      } catch (error) {
        console.warn("[viewer] the settings could not be imported:", error && error.message ? error.message : error);
        say(errorText(error));
      }
    });
    return {
      close() {
        closed = true;
        $export.add($import).off(".settings");
        $file.remove();
      },
    };
  }

  return { make, read, take, said, menu };
});
