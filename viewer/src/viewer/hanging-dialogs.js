/**
 * Hanging protocol dialogs in the viewer: "Save current layout as my protocol" (what is on screen as hanging-save.js makes a
 * general protocol of it: the studies it is for and a line for each pane, to change before it is saved) and "Manage my
 * protocols". Bootstrap 3 modals; never alert/confirm/prompt. Every name goes
 * in as text. Asks in the dialog before a delete. Keys typed here stay here (the viewer's single-key shortcuts are on the
 * document).
 *
 * Global `DVHangingDialogs` (classic script); module.exports for the pure helpers (test/hanging-protocol-client.test.js):
 *   openSave({ store, controller, canOrg, setStatus }) | openManage({ store, canOrg?, id?, states? })   canOrg(): the
 *     organisation's protocols too, not only the reader's, asked whenever it matters; id: the one to show
 *   openSaveState({ states, setStatus })   the state of this patient's screens (states: src/extensions/saved-state.js)
 *   configChanged()   what canOrg() says may have changed: the open dialog follows, and tells the reader
 *   saveAs({ store, controller, given }) -> Promise of the saved protocol: what is on screen, without a dialog; given is
 *     { name, scope?, auto?, match?, studies?, emptyPanes?, priors? }, as the dialog asks for them; what can't be stored as given is an error
 *   splitWords(text), defaultName(modalities, layout)
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVHangingDialogs = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const $ = DV.$;
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // "ct, Mr ,, " -> ["ct", "Mr"], once each.
  function splitWords(text) {
    const seen = [];
    String(text == null ? "" : text).split(",").map((word) => word.trim()).forEach((word) => {
      if (word && !seen.includes(word)) seen.push(word);
    });
    return seen;
  }

  // Modalities and layout only: no patient data and no study description in a name.
  function defaultName(modalities, layout) {
    return [modalities.map((list) => list.join("/")).filter(Boolean).join(" + "), layout].filter(Boolean).join(" ") || t("My protocol");
  }

  const orgOff = () => t("The organisation's protocols can't be made or changed here any more.");
  let open = null; // { $m, follow }: the dialog that is open, and what it does when the config has changed
  const configChanged = () => {
    if (open && !open.$m[0].isConnected) open = null; // its viewer is closed
    if (open) open.follow();
  };

  function modal(id, title, footer) {
    $(`#${id}`).remove();
    const $m = $(`<div class="modal fade" tabindex="-1" role="dialog" id="${id}"><div class="modal-dialog"><div class="modal-content">
      <div class="modal-header"><button type="button" class="close" data-dismiss="modal">&times;</button><h4 class="modal-title"></h4></div>
      <div class="modal-body"></div><div class="modal-footer">${footer}</div></div></div></div>`);
    $m.find(".modal-title").text(title);
    $m.find(".modal-header .close").attr("aria-label", t("Close"));
    $(DV.layerOf()).append($m);
    $m.on("hidden.bs.modal", () => {
      $m.remove();
      if (open && open.$m === $m) open = null;
    });
    $m.on("keydown", (event) => event.stopPropagation());
    return $m;
  }

  const textField = (id, label, value, hint) => $("<div class='form-group'></div>")
    .append($("<label></label>").attr("for", id).text(label))
    .append($("<input type='text' class='form-control input-sm' autocomplete='off'>").attr("id", id).val(value))
    .append(hint ? $("<p class='help-block'></p>").text(hint) : null);

  const layoutOf = (screen) => (screen.screens ? screen.screens.map((s) => s.layout).join(" + ") : screen.layout);
  const RULES = [
    ["modalities", "hp-save-modalities", () => t("Modalities, all of them")],
    ["bodyParts", "hp-save-bodyparts", () => t("Body parts, any of them")],
    ["descriptions", "hp-save-descriptions", () => t("Words in the study description, any of them")],
  ];
  // Everything of a stored protocol that an update replaces: what the new one hasn't goes.
  const CONTENT = { fold: undefined, screens: undefined, studies: undefined };
  // Whether the store keeps a newer member (its `accepts`): a host's server may refuse a protocol with one that it doesn't know.
  const takes = (store, member) => Array.isArray(store.accepts) && store.accepts.includes(member);
  const canKeepEmpty = (store) => takes(store, "emptyPanes");
  const KEEP_EMPTY = () => t("Panes that a study has nothing for stay on the screen, empty. Without this they go, and the images get the room.");

  // Which earlier studies a protocol takes for its priors: every member of `priors`. onChange(): one was changed.
  // -> { $part, value() -> `priors` without what is the default, undefined for none, words() -> what is chosen, in short }
  const BODY_PARTS = {
    near: () => t("The same body part, or one next to it"),
    same: () => t("The same body part only"),
    any: () => t("Any body part"),
  };
  const isYears = (value) => Number.isFinite(value) && value > 0;
  function priorsPart(given, onChange) {
    const { hpPriorsRule, HP_PRIORS } = DV.hangingRules;
    const chosen = hpPriorsRule(given);
    const $part = $("<div class='hp-priors'></div>");
    const $select = $("<select class='form-control input-sm hp-priors-part'></select>").attr("aria-label", t("Prior studies"))
      .append(HP_PRIORS.bodyPart.map((value) => $("<option></option>").val(value).text(BODY_PARTS[value]()))).val(chosen.bodyPart);
    // key: a member of two values; on: the one that a tick stands for.
    const tick = (key, on, text) => {
      const off = HP_PRIORS[key].find((value) => value !== on);
      const $input = $("<input type='checkbox'>").addClass(`hp-priors-${key}`).prop("checked", chosen[key] === on).on("change", () => {
        chosen[key] = $input.prop("checked") ? on : off;
        onChange();
      });
      return $("<label></label>").append($input, document.createTextNode(` ${text}`));
    };
    const $side = tick("laterality", "any", t("Also of the other side"));
    const $unknown = tick("unknown", "show", t("Also when the body part is not known, with a warning"));
    const $modality = tick("modality", "any", t("Also of another modality"));
    const $years = $("<input type='number' min='0' step='any' class='form-control input-sm hp-priors-maxYears'>").val(isYears(chosen.maxYears) ? chosen.maxYears : "");
    $years.on("change", () => {
      const years = Number($years.val());
      chosen.maxYears = isYears(years) ? years : Infinity;
      if (!isYears(years)) $years.val("");
      onChange();
    });
    // Of any body part neither the side nor what isn't known counts.
    const follow = () => $side.add($unknown).find("input").prop("disabled", chosen.bodyPart === "any");
    $select.on("change", () => {
      chosen.bodyPart = $select.val();
      follow();
      onChange();
    });
    follow();
    $part.append($select, $side, $modality, $unknown, $("<label></label>").append(document.createTextNode(`${t("Not older than, in years")} `), $years));
    $part.append($("<p class='help-block'></p>").text(t("Which earlier studies are hung as priors by themselves. Any other can still be opened by hand.")));
    const value = () => {
      const own = Object.keys(HP_PRIORS).filter((key) => chosen[key] !== HP_PRIORS[key][0]).map((key) => [key, chosen[key]]);
      if (isYears(chosen.maxYears)) own.push(["maxYears", chosen.maxYears]);
      return own.length ? Object.fromEntries(own) : undefined;
    };
    return { $part, value, words: () => `${BODY_PARTS[chosen.bodyPart]()}${Object.keys(value() || {}).some((key) => key !== "bodyPart") ? " *" : ""}` };
  }

  // The studies that the protocol is for. onChange(): a rule was typed.
  function studiesPart(draft, onChange) {
    const $part = $("<div class='hp-save-studies'></div>");
    $part.append($("<h5></h5>").text(t("Use when a patient has")));
    const { isPriorRule, HP_MAX_PRIOR } = DV.hangingRules;
    const isMany = draft.rules.length > 2;
    draft.rules.forEach((rule, i) => {
      const $study = $("<fieldset class='hp-save-study'></fieldset>");
      const legend = i === 0 ? t("One study that fits") : isPriorRule(rule) ? t("And an earlier study like the first") : t("And another that fits");
      if (draft.rules.length > 1) $study.append($("<legend></legend>").text(isMany ? `${i + 1}. ${legend}` : legend));
      if (isPriorRule(rule)) {
        const $which = $("<select class='form-control input-sm hp-save-prior'></select>").attr("aria-label", legend);
        const option = (value, label) => $which.append($("<option></option>").val(value).text(label));
        option(1, t("The most recent one"));
        for (let n = 2; n <= Math.min(HP_MAX_PRIOR, Math.max(3, Number(rule.prior) || 0)); n++) option(n, t("Number {n}, the newest first", { n }));
        option("oldest", t("The oldest one"));
        $which.val(String(rule.prior)).on("change", () => {
          rule.prior = $which.val() === "oldest" ? "oldest" : Number($which.val());
          onChange();
        });
        $part.append($study.append($which));
        return;
      }
      const $fields = $("<div class='hp-save-fields'></div>").appendTo($study);
      for (const [key, id, label] of RULES) {
        const $field = textField(i ? `${id}-${i + 1}` : id, label(), (rule[key] || []).join(", "));
        $field.find("input").on("input", (event) => {
          rule[key] = splitWords(event.currentTarget.value);
          onChange();
        });
        $fields.append($field);
      }
      $part.append($study);
    });
    $part.append($("<p class='help-block'></p>").text(isMany || draft.rules.some(isPriorRule)
      ? t("Separate several values with commas; an empty field fits any study. The protocol is applied by itself only when the patient has all of these studies.")
      : draft.rules.length > 1 ? t("Separate several values with commas; an empty field fits any study. The protocol opens from either of the two, whichever is older; of several that fit, the closest in date is taken.")
      : t("Separate several values with commas; an empty field fits any study.")));
    return $part;
  }

  // One line for each cell. -> { $part, refresh(problems) }: problems says per cell what would be there instead.
  function panesPart(draft, onChange) {
    const { hangingSave } = DV;
    const $list = $("<ol class='list-unstyled hp-save-panes'></ol>");
    const rows = draft.panes.map((pane, i) => {
      const $row = $("<li class='hp-save-pane'></li>").attr("data-pane", i + 1);
      const $words = $("<span class='hp-save-words'></span>");
      if (pane.isBlank) {
        $row.append($("<span class='hp-save-number'></span>").text(`${i + 1}. `), $words.text(hangingSave.describe(draft, i)));
        return { $row, refresh() {} };
      }
      const $on = $("<input type='checkbox' class='hp-save-on'>").prop("checked", true).on("change", (event) => {
        pane.on = event.currentTarget.checked;
        onChange();
      });
      $row.append($("<label></label>").append($on, ` ${i + 1}. `, $words));
      const $more = $("<div class='hp-save-more'></div>");
      if (pane.choices.length > 1 && pane.follows == null) {
        const $rule = $("<select class='form-control input-sm hp-save-rule'></select>").attr("aria-label", t("Which series pane {n} takes", { n: i + 1 }));
        pane.choices.forEach((choice, k) => $rule.append($("<option></option>").val(k).text(hangingSave.selectorWords({ ...choice.selector, view: pane.source.view }))));
        $rule.val(pane.choice).on("change", () => {
          pane.choice = Number($rule.val());
          onChange();
        });
        $more.append($rule);
      }
      if (hangingSave.shownWords({ look: pane.source.look, fuse: pane.fuse })) {
        $more.append($("<label class='hp-save-look'></label>").append(
          $("<input type='checkbox'>").prop("checked", true).on("change", (event) => {
            pane.withLook = event.currentTarget.checked;
            onChange();
          }),
          ` ${t("Keep how it is shown")}`,
        ));
      }
      const $note = $("<div class='text-muted small hp-save-note'></div>");
      const $problem = $("<div class='text-danger small hp-save-problem'></div>");
      $row.append($more, $note, $problem);
      return {
        $row,
        refresh(problem) {
          $words.text(hangingSave.describe(draft, i));
          $row.toggleClass("text-muted", !pane.on);
          $more.prop("hidden", !pane.on || !$more.children().length);
          const left = hangingSave.leftOutWords(draft, i);
          const notes = [hangingSave.noteOf(draft, i), left.length ? t("Not kept: {what}", { what: left.join(", ") }) : ""].filter(Boolean);
          $note.text(notes.join(" ")).prop("hidden", !notes.length);
          $problem.text(problem || "").prop("hidden", !problem);
        },
      };
    });
    $list.append(rows.map((row) => row.$row));
    const $part = $("<div></div>").append($("<h5 class='hp-save-panes-title'></h5>").text(t("Panes")), $list);
    return { $part, refresh: (problems) => rows.forEach((row, i) => row.refresh(problems[i])) };
  }

  function openSave({ store, controller, canOrg, setStatus }) {
    const screen = controller.screenForSave();
    if (!screen.panes.length) {
      if (setStatus) setStatus(t("No series on screen to save"));
      return;
    }
    const { hangingSave } = DV;
    const draft = hangingSave.draftOf(screen);
    const started = controller.startedFrom();
    const source = started && (started.scope !== "org" || canOrg()) ? started : null;
    const $m = modal("hp-save-modal", t("Save current layout as my protocol"),
      `<button type="button" class="btn btn-default hp-save-cancel" data-dismiss="modal"></button> <button type="button" class="btn btn-default hp-save-update"></button> <button type="button" class="btn btn-primary hp-save-ok"></button>`);
    $m.find(".modal-dialog").addClass("modal-lg");
    $m.find(".hp-save-cancel").text(t("Cancel"));
    $m.find(".hp-save-ok").text(source ? t("Save as new") : t("Save"));
    if (source) $m.find(".hp-save-update").text(t("Update {name}", { name: source.name }));
    else $m.find(".hp-save-update").remove();
    const $body = $m.find(".modal-body");
    // Every window with panes is one screen of the protocol.
    if (screen.screens) $body.append($("<p class='help-block hp-save-screens'></p>").text(t("Saves the panes of all {count} screens, each with its own layout.", { count: screen.screens.length })));
    $body.append(textField("hp-save-name", t("Name"), source ? source.name : defaultName(draft.rules.map((rule) => rule.modalities || []), layoutOf(screen))));
    $body.append($("<div class='hp-name-error text-danger' role='alert' hidden></div>"));

    const given = () => ({
      name: $body.find("#hp-save-name").val(),
      scope: $body.find("#hp-save-scope").val() || "personal",
      auto: $body.find("#hp-save-auto").prop("checked"),
      emptyPanes: $body.find("#hp-save-keep-empty").prop("checked") ? "keep" : undefined,
      priors: priors ? priors.value() : undefined,
    });
    const hasPrior = draft.roles.paired ? draft.rules.some(DV.hangingRules.isPriorRule) : draft.panes.some((pane) => pane.study === "prior");
    const priors = hasPrior && takes(store, "priors") ? priorsPart(screen.priors, () => refresh()) : null;
    const refresh = () => panes.refresh(hangingSave.replay(draft, hangingSave.protocolOf(draft, given())));
    const panes = panesPart(draft, refresh);
    $body.append(studiesPart(draft, refresh));
    if (priors) $body.append($("<h5 class='hp-save-panes-title'></h5>").text(t("Prior studies")), priors.$part.attr("id", "hp-save-priors"));
    $body.append(panes.$part);
    for (const note of draft.notes) $body.append($("<p class='text-warning small hp-save-general'></p>").text(note));
    $body.append($("<p class='text-muted small'></p>").text(t("A protocol fits other patients: the slice, zoom, pan, crops and the place on a slide aren't part of it. \"Save the state for this patient\" keeps them.")));
    $body.append($("<div class='checkbox'></div>").append($("<label></label>")
      .append("<input type='checkbox' id='hp-save-auto'> ")
      .append(document.createTextNode(t("Apply automatically on open")))));
    $body.find("#hp-save-auto").prop("checked", source ? source.auto !== false : true);
    if (canKeepEmpty(store)) {
      $body.append($("<div class='checkbox'></div>").append($("<label></label>").attr("title", KEEP_EMPTY())
        .append("<input type='checkbox' id='hp-save-keep-empty'> ")
        .append(document.createTextNode(t("Keep empty panes")))));
      $body.find("#hp-save-keep-empty").prop("checked", !!source && source.emptyPanes === "keep");
    }
    if (canOrg()) {
      $body.append($("<div class='form-group hp-save-scope'></div>")
        .append($("<label for='hp-save-scope'></label>").text(t("Scope")))
        .append($("<select id='hp-save-scope' class='form-control input-sm'></select>").append(
          $("<option value='personal'></option>").text(t("Only me")),
          $("<option value='org'></option>").text(t("Organization")),
        ).val(source && source.scope === "org" ? "org" : "personal")));
    }
    const $error = $("<div class='hp-save-error alert alert-danger' role='alert' hidden></div>");
    $body.append($error);
    refresh();
    open = {
      $m,
      follow: () => {
        const $scope = $body.find("#hp-save-scope");
        if (canOrg() || !$scope.length) return;
        const chosen = $scope.val() === "org";
        $body.find(".hp-save-scope").remove();
        if (source && source.scope === "org") $m.find(".hp-save-update").remove();
        if (chosen) $error.text(t("The organisation's protocols can't be made or changed here any more. Save keeps this one for you only.")).prop("hidden", false);
      },
    };

    const keep = (run) => {
      const $buttons = $m.find(".hp-save-ok, .hp-save-update").prop("disabled", true);
      const $nameError = $body.find(".hp-name-error");
      $nameError.prop("hidden", true).text("");
      $error.prop("hidden", true).text("");
      run(hangingSave.protocolOf(draft, given())).then((saved) => {
        if (controller.closed) return; // saved all the same; the page may show another study by now
        controller.markSaved(saved);
        if (setStatus) setStatus(t("Saved protocol: {name}", { name: saved.name }));
        $m.modal("hide");
      }).catch((error) => {
        const message = DVHangingProtocols.errorMessage(error); // eslint-disable-line no-undef
        if (error.code === "name_taken") $nameError.text(message).prop("hidden", false);
        else $error.text(message).prop("hidden", false);
        $buttons.prop("disabled", false);
      });
    };
    $m.find(".hp-save-ok").on("click", () => keep((protocol) => store.save(protocol)));
    // As it is now, not as it was when it was hung: only what the dialog shows is replaced.
    $m.find(".hp-save-update").on("click", () => keep((protocol) => store.update(source.id, { ...CONTENT, ...(canKeepEmpty(store) ? { emptyPanes: undefined } : {}), ...(takes(store, "priors") ? { priors: undefined } : {}), ...protocol, version: source.version })));
    $m.on("shown.bs.modal", () => DV.hasFocus($m) && $body.find("#hp-save-name").trigger("focus").trigger("select"));
    $m.modal("show");
  }

  const MATCH = ["modalities", "bodyParts", "descriptions"];
  function checkRule(rule, what, canBePrior = false) {
    if (typeof rule !== "object" || !rule || Array.isArray(rule)) throw new Error(`saveCurrentAs: ${what} must be an object of lists`);
    if (canBePrior && rule.prior !== undefined) {
      const max = DV.hangingRules.HP_MAX_PRIOR;
      if (Object.keys(rule).length > 1) throw new Error(`saveCurrentAs: ${what} must have prior alone, or lists`);
      if (rule.prior !== "oldest" && !(Number.isInteger(rule.prior) && rule.prior >= 1 && rule.prior <= max)) throw new Error(`saveCurrentAs: ${what}.prior must be a number from 1 to ${max}, or "oldest"`);
      return;
    }
    for (const [key, list] of Object.entries(rule)) {
      if (!MATCH.includes(key)) throw new Error(`saveCurrentAs: ${what}.${key} is not known`);
      if (list !== undefined && !(Array.isArray(list) && list.every((word) => typeof word === "string"))) {
        throw new Error(`saveCurrentAs: ${what}.${key} must be a list of texts`);
      }
    }
  }

  function checkPriors(priors, store) {
    if (typeof priors !== "object" || !priors || Array.isArray(priors)) throw new Error("saveCurrentAs: priors must be an object");
    if (!takes(store, "priors")) throw new Error("saveCurrentAs: the protocol store doesn't say that it accepts priors");
    const { HP_PRIORS } = DV.hangingRules;
    for (const [key, value] of Object.entries(priors)) {
      if (key === "maxYears" ? !(Number.isFinite(value) && value > 0) : !(Object.hasOwn(HP_PRIORS, key) && HP_PRIORS[key].includes(value))) {
        throw new Error(`saveCurrentAs: priors.${key} can't be ${JSON.stringify(value)}`);
      }
    }
  }

  function checkGiven({ scope, match, studies, emptyPanes, priors }, store) {
    if (priors !== undefined) checkPriors(priors, store);
    if (emptyPanes !== undefined && !["drop", "keep"].includes(emptyPanes)) throw new Error(`saveCurrentAs: emptyPanes ${JSON.stringify(emptyPanes)} is neither "drop" nor "keep"`);
    if (emptyPanes === "keep" && !canKeepEmpty(store)) throw new Error("saveCurrentAs: the protocol store doesn't say that it accepts emptyPanes");
    if (scope !== undefined && scope !== "personal" && scope !== "org") {
      throw new Error(`saveCurrentAs: scope ${JSON.stringify(scope)} is neither "personal" nor "org"`);
    }
    if (match != null && studies != null) throw new Error("saveCurrentAs takes match or studies, not both");
    if (match != null) checkRule(match, "match");
    if (studies == null) return;
    if (!Array.isArray(studies)) throw new Error("saveCurrentAs: studies must be a list of rules");
    studies.forEach((rule, i) => checkRule(rule, `studies[${i}]`, i > 0));
  }

  async function saveAs({ store, controller, given }) {
    const name = String(given.name == null ? "" : given.name).trim();
    if (!name) throw new Error("saveCurrentAs needs a name");
    checkGiven(given, store);
    const screen = controller.screenForSave();
    if (!screen.panes.length) throw new Error("there is no series on screen to save");
    const { hangingSave } = DV;
    if (given.priors) screen.priors = given.priors;
    const draft = hangingSave.draftOf(screen);
    if (given.studies) {
      if (given.studies.length !== draft.rules.length) throw new Error(`saveCurrentAs: studies must have ${draft.rules.length} (one for each study on screen)`);
      // A rule of the other sort takes the place of the draft's; of the same sort, only what it says.
      draft.rules = draft.rules.map((rule, i) => {
        const wanted = given.studies[i];
        if (wanted.prior !== undefined || !Object.keys(wanted).length) return { ...rule, ...wanted };
        return rule.prior != null ? { modalities: [], bodyParts: [], descriptions: [], ...wanted } : { ...rule, ...wanted };
      }).map((rule) => (rule.prior != null ? { prior: rule.prior } : rule));
    }
    const isPair = draft.rules.length > 1;
    if (given.match && isPair) throw new Error("saveCurrentAs: several studies are on screen, which studies says, not match");
    const protocol = hangingSave.protocolOf(draft, { name, scope: given.scope, auto: given.auto, emptyPanes: given.emptyPanes, priors: takes(store, "priors") ? screen.priors : undefined });
    if (given.match) {
      // The rule as a host has always given it: any one of its modalities will do.
      const match = { ...draft.rules[0], ...given.match };
      protocol.match = Object.fromEntries(MATCH.map((key) => [key, match[key] || []]));
      delete protocol.studies;
    }
    return store.save(protocol);
  }

  // The screens of this patient as they are, under a name. states: createSavedStates() (src/extensions/saved-state.js).
  function openSaveState({ states, setStatus }) {
    const $m = modal("hp-state-modal", t("Save the state for this patient"),
      `<button type="button" class="btn btn-default hp-state-cancel" data-dismiss="modal"></button> <button type="button" class="btn btn-primary hp-state-ok"></button>`);
    $m.find(".hp-state-cancel").text(t("Cancel"));
    const $ok = $m.find(".hp-state-ok").text(t("Save"));
    const $body = $m.find(".modal-body");
    const taken = states.list().map((state) => state.name);
    let name = t("As I left it");
    for (let n = 2; taken.includes(name); n++) name = t("As I left it ({n})", { n });
    $body.append(textField("hp-state-name", t("Name"), name));
    const $error = $("<div class='hp-state-error text-danger' role='alert' hidden></div>");
    $body.append($error, $("<p class='text-muted small'></p>").text(t("Every pane exactly as it is now, with its slice, zoom, camera and place on a slide. It is listed at the top of the Protocol menu whenever one of these studies is open, and is never applied by itself.")));
    const commit = () => {
      const typed = $body.find("#hp-state-name").val().trim();
      const fail = (text) => {
        $error.text(text).prop("hidden", false);
        $ok.prop("disabled", false);
      };
      if (!typed) return fail(t("Give it a name."));
      $error.prop("hidden", true);
      $ok.prop("disabled", true);
      states.save(typed).then((saved) => {
        if (setStatus) {
          setStatus(saved && saved.isOnPage
            ? t("Kept only until this page is closed: {name}", { name: typed })
            : t("Saved for this patient: {name}", { name: typed }));
        }
        $m.modal("hide");
      }).catch((error) => fail(error.code === "name_taken"
        ? t("A saved state named \"{name}\" already exists", { name: typed })
        : DVHangingProtocols.errorMessage(error))); // eslint-disable-line no-undef
    };
    $ok.on("click", commit);
    $body.find("#hp-state-name").on("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      commit();
    });
    $m.on("shown.bs.modal", () => DV.hasFocus($m) && $body.find("#hp-state-name").trigger("focus").trigger("select"));
    $m.modal("show");
  }

  function openManage({ store, canOrg = () => false, id = null, states = null }) {
    const $m = modal("hp-manage-modal", t("Manage my protocols"), `<button type="button" class="btn btn-default" data-dismiss="modal"></button>`);
    $m.find(".modal-footer .btn-default").text(t("Close"));
    const $body = $m.find(".modal-body");
    const $notes = $("<div class='hp-manage-notes alert alert-info' role='status' hidden></div>");
    const $error = $("<div class='hp-manage-error alert alert-danger' role='alert' hidden></div>");
    const $list = $("<ul class='list-group hp-manage-list'></ul>");
    const $help = $("<p class='text-muted small hp-manage-help'></p>")
      .text(t("When two of your protocols fit a study equally well, the higher one in this list is used. A protocol with more matching rules still comes first, wherever it is."));
    $body.append($help, $error, $notes, $list);
    const fail = (error) => $error.text(DVHangingFiles.errorText(error) || DVHangingProtocols.errorMessage(error)).prop("hidden", false); // eslint-disable-line no-undef

    // Protocols from files, each kept as one of the reader's own; what a file asks for and isn't used is said.
    const $file = $("<input type='file' class='hp-manage-file' accept='.dcm,application/dicom' multiple>").css("display", "none");
    const $import = $("<button type='button' class='btn btn-default pull-left hp-manage-import'></button>").text(t("Import from a DICOM file..."));
    $m.find(".modal-footer").prepend($import, $file);
    $import.on("click", () => $file[0].click());
    $file.on("change", async () => {
      const files = [...$file[0].files];
      $file.val("");
      $error.prop("hidden", true);
      $notes.prop("hidden", true).empty();
      $import.prop("disabled", true);
      for (const file of files) {
        try {
          const read = await DVHangingFiles.fromFile(new Uint8Array(await file.arrayBuffer())); // eslint-disable-line no-undef
          const { protocol, notes } = await DVHangingFiles.keep(store, read); // eslint-disable-line no-undef
          $notes.prop("hidden", false).append($("<p></p>").text(notes.length
            ? t("Imported: {name}. Not everything in the file can be used:", { name: protocol.name })
            : t("Imported: {name}", { name: protocol.name })));
          if (notes.length) $notes.append($("<ul></ul>").append(notes.map((note) => $("<li></li>").text(note))));
          draw();
        } catch (error) {
          fail(error);
        }
      }
      $import.prop("disabled", false);
    });

    const unfolded = new Set(); // the protocols whose choice of priors is open, which a change leaves so
    let withOrg = canOrg();
    open = {
      $m,
      follow: () => {
        if (canOrg() === withOrg) return;
        withOrg = !withOrg;
        $error.prop("hidden", true);
        if (withOrg) return draw();
        // Only the organisation's go: a name being typed for one of the reader's stays.
        const org = store.list().filter((p) => p && p.scope === "org").map((p) => p.id);
        const $rows = $list.find(".hp-manage-row").filter((i, el) => org.includes(el.dataset.protocolId));
        if (!$rows.length) return;
        $list.find(".hp-manage-heading").first().remove();
        $rows.remove();
        fail(Object.assign(new Error(orgOff()), { code: "switched_off" }));
      },
    };
    const draw = () => {
      if (!$m[0].isConnected) return; // the dialog or the viewer has closed meanwhile
      // In the store's order: the order that breaks ties.
      const of = (scope) => store.list().filter((p) => p && p.scope === scope);
      const mine = of("personal");
      const org = withOrg ? of("org") : [];
      // One asked for by its id is shown although it can only be used.
      const other = org.length || !id ? [] : of("org").filter((p) => p.id === id);
      $list.empty();
      const heading = (text) => $list.append($("<li class='list-group-item hp-manage-heading text-muted'></li>").text(text));
      if (org.length || other.length) heading(t("Organization"));
      org.forEach((protocol, i) => $list.append(row(protocol, i, org)));
      other.forEach((protocol) => $list.append(row(protocol, 0, other).find("button, input").prop("disabled", true).end()));
      if (org.length || other.length) heading(t("Mine"));
      if (!mine.length) $list.append($("<li class='list-group-item hp-manage-empty'></li>").text(t("You have no protocols yet. Use Save current layout as my protocol.")));
      mine.forEach((protocol, i) => $list.append(row(protocol, i, mine)));
      const saved = states ? states.list() : [];
      if (saved.length) heading(t("Saved for this patient"));
      saved.forEach((state) => $list.append(stateRow(state)));
    };

    // "Delete" asks first, in the row. run() -> a Promise
    const askDelete = ($actions, question, run) => {
      const $yes = $("<button type='button' class='btn btn-danger btn-xs hp-manage-delete-ok'></button>").text(t("Delete"));
      const $no = $("<button type='button' class='btn btn-default btn-xs'></button>").text(t("Keep it"));
      $actions.empty().append($("<span></span>").text(`${question} `), $no, " ", $yes);
      $no.on("click", draw);
      $yes.on("click", () => {
        $error.prop("hidden", true);
        run().then(draw).catch(fail);
      });
    };

    const stateRow = (state) => {
      const $delete = $("<button type='button' class='btn btn-default btn-xs hp-manage-delete'></button>").text(t("Delete"));
      const $actions = $("<div class='hp-manage-actions'></div>").append($delete);
      $delete.on("click", () => askDelete($actions, t("Delete this saved state? This cannot be undone."), () => states.remove(state.id)));
      return $("<li class='list-group-item hp-manage-state'></li>").attr("data-state-id", state.id)
        .append($("<div class='hp-manage-name'></div>").text(state.name), $actions);
    };

    // Up/down: the whole personal list in its new order, one request. focusClass: the button to focus after.
    const move = (mine, i, by, focusClass) => {
      const ids = mine.map((p) => p.id);
      [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
      $error.prop("hidden", true);
      const refocus = () => {
        const $row = $list.find(`[data-protocol-id="${ids[i + by]}"]`);
        const $button = $row.find(`.${focusClass}`);
        ($button.is(":disabled") ? $row.find(".hp-manage-up, .hp-manage-down").not(":disabled") : $button).first().trigger("focus");
      };
      store.reorder(mine[0].scope, ids).then(() => {
        draw();
        refocus();
      }).catch((error) => {
        fail(error);
        draw();
      });
    };

    const row = (protocol, i, mine) => {
      const $row = $("<li class='list-group-item hp-manage-row'></li>").attr("data-protocol-id", protocol.id).toggleClass("hp-manage-current", protocol.id === id);
      const words = (rule) => [rule.modalities, rule.bodyParts, rule.descriptions].flatMap((list) => list || []).join(", ") || t("Any study");
      // A damaged one is in no other list: here it can be deleted.
      const detail = DV.hpHangable(protocol) ? (protocol.studies || [protocol.match || {}]).map(words).join(" + ") : t("Damaged, never used");
      const $name = $("<div class='hp-manage-name'></div>").text(protocol.name);
      const $detail = $("<small class='text-muted'></small>").text(t("{rules}, layout {layout}", { rules: detail, layout: protocol.layout }));
      const $auto = $("<label class='hp-manage-auto'></label>")
        .append($("<input type='checkbox'>").prop("checked", protocol.auto !== false))
        .append(document.createTextNode(` ${t("Automatic")}`));
      const $keep = canKeepEmpty(store) ? $("<label class='hp-manage-keep-empty'></label>").attr("title", KEEP_EMPTY())
        .append($("<input type='checkbox'>").prop("checked", protocol.emptyPanes === "keep"))
        .append(document.createTextNode(` ${t("Keep empty panes")}`)) : null;
      const priors = takes(store, "priors") && DV.hpHangable(protocol) && DV.protocolHangsPrior(protocol) ? priorsPart(protocol.priors, () => change({ priors: priors.value() })) : null;
      const $priors = priors && $("<details class='hp-manage-priors'></details>").prop("open", unfolded.has(protocol.id))
        .append($("<summary></summary>").text(t("Prior studies: {which}", { which: priors.words() })), priors.$part)
        .on("toggle", (event) => (event.currentTarget.open ? unfolded.add(protocol.id) : unfolded.delete(protocol.id)));
      const $rename = $("<button type='button' class='btn btn-default btn-xs hp-manage-rename'></button>").text(t("Rename"));
      const $delete = $("<button type='button' class='btn btn-default btn-xs hp-manage-delete'></button>").text(t("Delete"));
      const $export = $("<button type='button' class='btn btn-default btn-xs hp-manage-export'></button>").text(t("Export"))
        .attr("title", t("Save as a DICOM Hanging Protocol file")).prop("disabled", !DV.hpHangable(protocol));
      const $up = $("<button type='button' class='btn btn-default btn-xs hp-manage-up'><i class='fas fa-arrow-up' aria-hidden='true'></i></button>")
        .attr({ "aria-label": t("Move {name} up", { name: protocol.name }), title: t("Move up") }).prop("disabled", i === 0);
      const $down = $("<button type='button' class='btn btn-default btn-xs hp-manage-down'><i class='fas fa-arrow-down' aria-hidden='true'></i></button>")
        .attr({ "aria-label": t("Move {name} down", { name: protocol.name }), title: t("Move down") }).prop("disabled", i === mine.length - 1);
      const $actions = $("<div class='hp-manage-actions'></div>").append($up, " ", $down, " ", $auto, " ", $keep, $keep ? " " : null, $rename, " ", $export, " ", $delete);
      $row.append($name, $detail, $priors, $actions);
      $up.on("click", () => move(mine, i, -1, "hp-manage-up"));
      $down.on("click", () => move(mine, i, 1, "hp-manage-down"));

      const change = (changes) => {
        $error.prop("hidden", true);
        store.update(protocol.id, { version: protocol.version, ...changes }).then(redraw).catch((error) => {
          fail(error);
          redraw();
        });
      };
      // The row is another after that: the keyboard stays at the choice it was at.
      const redraw = () => {
        // Looked up: the store may have told of the change, and the list be drawn again, before.
        const choices = () => $list.find(".hp-manage-row").filter((k, el) => el.dataset.protocolId === protocol.id).find("input, select");
        const at = choices().index(document.activeElement);
        draw();
        if (at >= 0) choices().eq(at).trigger("focus");
      };
      $auto.find("input").on("change", (event) => change({ auto: event.currentTarget.checked }));
      if ($keep) $keep.find("input").on("change", (event) => change({ emptyPanes: event.currentTarget.checked ? "keep" : undefined }));

      $export.on("click", () => {
        $error.prop("hidden", true);
        DVHangingFiles.toFile(protocol).then(DVHangingFiles.download).catch(fail); // eslint-disable-line no-undef
      });

      $rename.on("click", () => {
        const $input = $("<input type='text' class='form-control input-sm hp-manage-name-input' autocomplete='off'>").val(protocol.name).attr("aria-label", t("New name"));
        const $save = $("<button type='button' class='btn btn-primary btn-xs hp-manage-rename-ok'></button>").text(t("Save"));
        const $cancel = $("<button type='button' class='btn btn-default btn-xs'></button>").text(t("Cancel"));
        $name.empty().append($input);
        $actions.empty().append($save, " ", $cancel);
        $input.trigger("focus").trigger("select");
        $cancel.on("click", draw);
        const commit = () => {
          $error.prop("hidden", true);
          store.update(protocol.id, { version: protocol.version, name: $input.val() }).then(draw).catch(fail);
        };
        $save.on("click", commit);
        $input.on("keydown", (event) => { if (event.key === "Enter") commit(); });
      });

      $delete.on("click", () => askDelete($actions, t("Delete this protocol? This cannot be undone."), () => store.remove(protocol.id)));
      return $row;
    };

    draw();
    // What is changed elsewhere shows here too, but never over a name being typed or a question that is open: those draw
    // the list again when they are done.
    let drawn = JSON.stringify(store.list());
    const offStore = store.on(() => {
      const now = JSON.stringify(store.list());
      if (now === drawn || $list.find(".hp-manage-name-input, .hp-manage-delete-ok").length) return;
      drawn = now;
      const focused = document.activeElement && $list[0].contains(document.activeElement) ? document.activeElement : null;
      const at = focused && focused.closest("[data-protocol-id]");
      draw();
      const again = at && [...$list[0].querySelectorAll("[data-protocol-id]")].find((el) => el.dataset.protocolId === at.dataset.protocolId);
      const same = again && [...again.querySelectorAll("button, input, select")][[...at.querySelectorAll("button, input, select")].indexOf(focused)];
      if (same) same.focus();
    });
    $m.on("hidden.bs.modal", () => typeof offStore === "function" && offStore());
    // Not just what this page loaded: another window may have changed them.
    store.refresh().then((list) => { if (list) draw(); }).catch((error) => {
      console.warn("[hanging] the protocols could not be read again:", error && error.message ? error.message : error);
    });
    if (id) $m.on("shown.bs.modal", () => {
      const current = $list.find(".hp-manage-current")[0]; // none: deleted elsewhere while the dialog was opening
      if (current) DV.reveal(current, { block: "nearest" });
    });
    $m.modal("show");
  }

  return { openSave, openSaveState, openManage, configChanged, saveAs, splitWords, defaultName };
});
