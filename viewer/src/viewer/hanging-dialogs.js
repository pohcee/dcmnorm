/**
 * Hanging protocol dialogs in the viewer: "Save current layout as my protocol"
 * and "Manage my protocols". Bootstrap 3 modals; never alert/confirm/prompt. Every name goes
 * in as text. Asks in the dialog before a delete. Keys typed here stay here (the viewer's single-key shortcuts are on the
 * document).
 *
 * Global `DVHangingDialogs` (classic script); module.exports for the pure helpers (test/hanging-protocol-client.test.js):
 *   openSave({ store, controller, canOrg, setStatus }) | openManage({ store, canOrg?, id? })   canOrg(): the
 *     organisation's protocols too, not only the reader's, asked whenever it matters; id: the one to show
 *   configChanged()   what canOrg() says may have changed: the open dialog follows, and tells the reader
 *   saveAs({ store, controller, given }) -> Promise of the saved protocol: what is on screen, without a dialog; given is
 *     { name, scope?, auto?, match? }, as the dialog asks for them; what can't be stored as given is an error
 *   splitWords(text), defaultName(study, layout)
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

  // Modality and layout only: no patient data and no study description in a name.
  function defaultName(study, layout) {
    const modalities = ((study && study.modalities) || []).filter((m) => !["SR", "KO", "PR", "SC", "OT", "DOC"].includes(m));
    return [modalities.join("/"), layout].filter(Boolean).join(" ") || t("My protocol");
  }

  const protocolFrom = (screen, form) => {
    const protocol = DV.buildProtocolFromPanes({
      name: form.name,
      study: screen.study,
      panes: screen.panes,
      layout: screen.layout,
      link: screen.link,
      scope: form.scope,
      screens: screen.screens,
    });
    screen.samesAsStack.forEach(([index, stack]) => { protocol.panes[index] = { study: "current", sameAsPane: stack }; });
    protocol.auto = form.auto;
    protocol.match = { modalities: form.modalities, bodyParts: form.bodyParts, descriptions: form.descriptions };
    return protocol;
  };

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

  function openSave({ store, controller, canOrg, setStatus }) {
    const screen = controller.screenForSave();
    if (!screen.panes.length) {
      if (setStatus) setStatus(t("No series on screen to save"));
      return;
    }
    const proposed = oneScreenProposal(screen);
    // Every window with panes is one screen of the protocol.
    const screens = screen.screens || null;
    const $m = modal("hp-save-modal", t("Save current layout as my protocol"),
      `<button type="button" class="btn btn-default" data-dismiss="modal"></button> <button type="button" class="btn btn-primary hp-save-ok"></button>`);
    $m.find(".modal-footer .btn-default").text(t("Cancel"));
    $m.find(".hp-save-ok").text(t("Save"));
    const $body = $m.find(".modal-body");
    if (screens) $body.append($("<p class='help-block hp-save-screens'></p>").text(t("Saves the panes of all {count} screens, each with its own layout.", { count: screens.length })));
    $body.append(textField("hp-save-name", t("Name"), defaultName(screen.study, screens ? screens.map((s) => s.layout).join(" + ") : screen.layout)));
    $body.append($("<div class='hp-name-error text-danger' role='alert' hidden></div>"));
    $body.append($("<p class='help-block'></p>").text(t("Applies to studies that fit everything below. Separate several values with commas; an empty field fits any study.")));
    $body.append(textField("hp-save-modalities", t("Modalities"), (proposed.match.modalities || []).join(", ")));
    $body.append(textField("hp-save-bodyparts", t("Body parts"), (proposed.match.bodyParts || []).join(", ")));
    $body.append(textField("hp-save-descriptions", t("Words in the study description"), ""));
    $body.append($("<div class='checkbox'></div>").append($("<label></label>")
      .append("<input type='checkbox' id='hp-save-auto' checked> ")
      .append(document.createTextNode(t("Apply automatically on open")))));
    if (canOrg()) {
      $body.append($("<div class='form-group hp-save-scope'></div>")
        .append($("<label for='hp-save-scope'></label>").text(t("Scope")))
        .append($("<select id='hp-save-scope' class='form-control input-sm'></select>").append(
          $("<option value='personal'></option>").text(t("Only me")),
          $("<option value='org'></option>").text(t("Organization")),
        )));
    }
    const $error = $("<div class='hp-save-error alert alert-danger' role='alert' hidden></div>");
    $body.append($error);
    open = {
      $m,
      follow: () => {
        const $scope = $body.find("#hp-save-scope");
        if (canOrg() || !$scope.length) return;
        const chosen = $scope.val() === "org";
        $body.find(".hp-save-scope").remove();
        if (chosen) $error.text(t("The organisation's protocols can't be made or changed here any more. Save keeps this one for you only.")).prop("hidden", false);
      },
    };

    $m.find(".hp-save-ok").on("click", () => {
      const $ok = $m.find(".hp-save-ok").prop("disabled", true);
      const $nameError = $body.find(".hp-name-error");
      $nameError.prop("hidden", true).text("");
      $error.prop("hidden", true).text("");
      const protocol = protocolFrom(screen, {
        name: $body.find("#hp-save-name").val(),
        scope: $body.find("#hp-save-scope").val() || "personal",
        auto: $body.find("#hp-save-auto").prop("checked"),
        modalities: splitWords($body.find("#hp-save-modalities").val()),
        bodyParts: splitWords($body.find("#hp-save-bodyparts").val()),
        descriptions: splitWords($body.find("#hp-save-descriptions").val()),
      });
      store.save(protocol).then((saved) => {
        if (controller.closed) return; // saved all the same; the page may show another study by now
        controller.markSaved(saved);
        if (setStatus) setStatus(t("Saved protocol: {name}", { name: saved.name }));
        $m.modal("hide");
      }).catch((error) => {
        const message = DVHangingProtocols.errorMessage(error); // eslint-disable-line no-undef
        if (error.code === "name_taken") $nameError.text(message).prop("hidden", false);
        else $error.text(message).prop("hidden", false);
        $ok.prop("disabled", false);
      });
    });
    $m.on("shown.bs.modal", () => DV.hasFocus($m) && $body.find("#hp-save-name").trigger("focus").trigger("select"));
    $m.modal("show");
  }

  const oneScreenProposal = (screen) =>
    DV.buildProtocolFromPanes({ name: "x", study: screen.study, panes: screen.panes, layout: screen.layout, screens: screen.screens });

  const MATCH = ["modalities", "bodyParts", "descriptions"];
  function checkGiven({ scope, match }) {
    if (scope !== undefined && scope !== "personal" && scope !== "org") {
      throw new Error(`saveCurrentAs: scope ${JSON.stringify(scope)} is neither "personal" nor "org"`);
    }
    if (match === undefined || match === null) return;
    if (typeof match !== "object" || Array.isArray(match)) throw new Error("saveCurrentAs: match must be an object of lists");
    for (const [key, list] of Object.entries(match)) {
      if (!MATCH.includes(key)) throw new Error(`saveCurrentAs: match.${key} is not known`);
      if (list !== undefined && !(Array.isArray(list) && list.every((word) => typeof word === "string"))) {
        throw new Error(`saveCurrentAs: match.${key} must be a list of texts`);
      }
    }
  }

  async function saveAs({ store, controller, given }) {
    const name = String(given.name == null ? "" : given.name).trim();
    if (!name) throw new Error("saveCurrentAs needs a name");
    checkGiven(given);
    const screen = controller.screenForSave();
    if (!screen.panes.length) throw new Error("there is no series on screen to save");
    const proposed = oneScreenProposal(screen).match;
    const match = { ...proposed, ...given.match };
    return store.save(protocolFrom(screen, {
      name,
      scope: given.scope === "org" ? "org" : "personal",
      auto: given.auto !== false,
      modalities: match.modalities || [],
      bodyParts: match.bodyParts || [],
      descriptions: match.descriptions || [],
    }));
  }

  function openManage({ store, canOrg = () => false, id = null }) {
    const $m = modal("hp-manage-modal", t("Manage my protocols"), `<button type="button" class="btn btn-default" data-dismiss="modal"></button>`);
    $m.find(".modal-footer .btn-default").text(t("Close"));
    const $body = $m.find(".modal-body");
    const $error = $("<div class='hp-manage-error alert alert-danger' role='alert' hidden></div>");
    const $list = $("<ul class='list-group hp-manage-list'></ul>");
    const $help = $("<p class='text-muted small hp-manage-help'></p>")
      .text(t("When two of your protocols fit a study equally well, the higher one in this list is used. A protocol with more matching rules still comes first, wherever it is."));
    $body.append($help, $error, $list);
    const fail = (error) => $error.text(DVHangingProtocols.errorMessage(error)).prop("hidden", false); // eslint-disable-line no-undef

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
      const match = protocol.match || {};
      // A damaged one is in no other list: here it can be deleted.
      const detail = DV.hpHangable(protocol)
        ? [match.modalities, match.bodyParts, match.descriptions].flatMap((list) => list || []).join(", ") || t("Any study")
        : t("Damaged, never used");
      const $name = $("<div class='hp-manage-name'></div>").text(protocol.name);
      const $detail = $("<small class='text-muted'></small>").text(t("{rules}, layout {layout}", { rules: detail, layout: protocol.layout }));
      const $auto = $("<label class='hp-manage-auto'></label>")
        .append($("<input type='checkbox'>").prop("checked", protocol.auto !== false))
        .append(document.createTextNode(` ${t("Automatic")}`));
      const $rename = $("<button type='button' class='btn btn-default btn-xs hp-manage-rename'></button>").text(t("Rename"));
      const $delete = $("<button type='button' class='btn btn-default btn-xs hp-manage-delete'></button>").text(t("Delete"));
      const $up = $("<button type='button' class='btn btn-default btn-xs hp-manage-up'><i class='fas fa-arrow-up' aria-hidden='true'></i></button>")
        .attr({ "aria-label": t("Move {name} up", { name: protocol.name }), title: t("Move up") }).prop("disabled", i === 0);
      const $down = $("<button type='button' class='btn btn-default btn-xs hp-manage-down'><i class='fas fa-arrow-down' aria-hidden='true'></i></button>")
        .attr({ "aria-label": t("Move {name} down", { name: protocol.name }), title: t("Move down") }).prop("disabled", i === mine.length - 1);
      const $actions = $("<div class='hp-manage-actions'></div>").append($up, " ", $down, " ", $auto, " ", $rename, " ", $delete);
      $row.append($name, $detail, $actions);
      $up.on("click", () => move(mine, i, -1, "hp-manage-up"));
      $down.on("click", () => move(mine, i, 1, "hp-manage-down"));

      $auto.find("input").on("change", (event) => {
        $error.prop("hidden", true);
        store.update(protocol.id, { version: protocol.version, auto: event.currentTarget.checked }).then(draw).catch((error) => {
          fail(error);
          draw();
        });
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

      $delete.on("click", () => {
        const $yes = $("<button type='button' class='btn btn-danger btn-xs hp-manage-delete-ok'></button>").text(t("Delete"));
        const $no = $("<button type='button' class='btn btn-default btn-xs'></button>").text(t("Keep it"));
        $actions.empty().append($("<span></span>").text(`${t("Delete this protocol? This cannot be undone.")} `), $no, " ", $yes);
        $no.on("click", draw);
        $yes.on("click", () => {
          $error.prop("hidden", true);
          store.remove(protocol.id).then(() => {
            draw();
          }).catch(fail);
        });
      });
      return $row;
    };

    draw();
    // Not just what this page loaded: another window may have changed them.
    store.refresh().then((list) => { if (list) draw(); });
    if (id) $m.on("shown.bs.modal", () => DV.reveal($list.find(".hp-manage-current")[0], { block: "nearest" }));
    $m.modal("show");
  }

  return { openSave, openManage, configChanged, saveAs, splitWords, defaultName };
});
