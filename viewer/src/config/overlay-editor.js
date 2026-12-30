// "Text on the images": the dialog in which the reader makes rules of what the corners of the panes say (src/overlay-rules/). On the left the
// rules in the order they are asked, in the middle the chosen one with a picture of the active pane, on the right what a line can have.
// Nothing changes on the panes before Save. What a rule says goes in as text, never as markup.
//
//   openOverlayEditor({ overlays, controller, words, onChange })
//     overlays: DV.viewerConfig.overlays; controller: the pane that the picture is of; words: { t, date }; onChange(listener): the config's
//   closeOverlayEditor(): without a question, as the viewer closes
import { ATTRIBUTES } from "../overlay-rules/attributes.js";
import { CORNERS, LIMITS, STUDY_ROLES, VIEWS, plain, readSet } from "../overlay-rules/check.js";
import { DEFAULT_RULES, EXAMPLES, VALUES } from "../overlay-rules/defaults.js";
import { mergeSets, same } from "../overlay-rules/merge.js";
import { shownOf } from "../overlay-rules/resolve.js";
import { freeId, put, remove, step, takeCorner, valueAt } from "./overlay-draft.js";
import { partText } from "./overlay.js";
import "../viewer/i18n.js";

const { t, tn } = globalThis.DVI18n;

const DV = (globalThis.DV = globalThis.DV || {});
const EMPTY = () => ({ version: 1, rules: [] });
const SHARE = 0.42; // of the pane's width: what a corner has (.viewport-hud[data-dv-lines])
const MOST_BYTES = 4 * 1024 * 1024;
let open = null; // { close() }

export function closeOverlayEditor() {
  if (open) open.close();
}

const cornerName = (id) => ({ tl: () => t("Top left"), tr: () => t("Top right"), bl: () => t("Bottom left"), br: () => t("Bottom right") })[id]();
const viewName = (id) =>
  ({ stack: () => t("Images"), tiles: () => t("Tiles"), plane: () => t("Plane (MPR)"), "3d": () => t("3D"), slide: () => t("Slide"), document: () => t("Document") })[id]();
const roleName = (role) => {
  if (typeof role === "object") return role.prior === "oldest" ? t("Oldest prior") : t("Prior {n}", { n: role.prior });
  const own = { current: () => t("Current study"), prior: () => t("Any prior"), sameDay: () => t("Same day"), later: () => t("Later study"), undated: () => t("Without a date") };
  return Object.hasOwn(own, role) ? own[role]() : role;
};
const valueName = (id) =>
  ({
    series: () => t("Series"),
    image: () => t("Image number"),
    link: () => t("Link group"),
    study: () => t("Study line"),
    notes: () => t("Notes and warnings"),
    window: () => t("Window"),
    zoom: () => t("Zoom"),
    lossy: () => t("Lossy compression"),
    magnification: () => t("Magnification"),
    slide: () => t("Slide"),
    level: () => t("Slide level"),
    focalPlane: () => t("Focal plane"),
    opticalPath: () => t("Optical path"),
    count: () => t("Count"),
    studyDate: () => t("Study date"),
    studyRole: () => t("Current or prior"),
    studyAge: () => t("Time to the open study"),
    studyDescription: () => t("Study description"),
    accession: () => t("Accession number"),
    patientName: () => t("Patient name"),
    patientId: () => t("Patient ID"),
    patientBirthDate: () => t("Birth date"),
  })[id]();
// DICOM's own names, as the standard has them.
const tagName = (tag) => [].concat(tag).map((one) => one.split(".").at(-1).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")).join(" / ");
const nameOf = (value) => (value.text !== undefined ? value.text : value.tag !== undefined ? tagName(value.tag) : valueName(value.value));
// A rule's own name; of those that come with the viewer in its language.
const ruleName = ({ id, name }) => {
  const known = {
    "default:slide": () => t("Slides"),
    "default:all": () => t("Everything else"),
    "example:ct": () => t("CT: slice and dose"),
    "example:mr": () => t("MR: TR and TE"),
    "example:mg": () => t("Mammography: view and dose"),
    "example:pt": () => t("PET: tracer"),
    "example:us": () => t("Ultrasound: output"),
    "example:prior": () => t("Priors: which one and how old"),
  };
  return Object.hasOwn(known, id) ? known[id]() : name || id;
};
const scopeName = (scope) => ({ personal: () => t("My rules"), org: () => t("Organization"), builtin: () => t("Viewer") })[scope]();

// The conditions: how they are typed, and what the pane has for a new one.
const words = (text) => [...new Set(text.split(",").map((word) => word.trim()).filter(Boolean))];
const CONDITIONS = {
  modalities: { name: () => t("Modality"), of: "Modality" },
  sopClassUids: { name: () => t("SOP Class UID"), of: "SOPClassUID" },
  views: { name: () => t("View"), all: () => VIEWS.map((id) => [id, viewName(id)]) },
  study: { name: () => t("Study"), all: () => [...STUDY_ROLES, { prior: 1 }, { prior: 2 }, { prior: 3 }, { prior: "oldest" }].map((role) => [role, roleName(role)]) },
  bodyParts: { name: () => t("Body part"), of: "BodyPartExamined" },
  descriptions: { name: () => t("Words in the series description"), of: "SeriesDescription" },
  imageTypes: { name: () => t("Image type, all of them"), of: "ImageType" },
  attributes: { name: () => t("DICOM attribute") },
};
const TESTS = {
  in: () => t("is one of"),
  contains: () => t("contains"),
  exists: () => t("is there"),
  missing: () => t("is not there"),
  min: () => t("is at least"),
  max: () => t("is at most"),
};
const testOf = (attribute) => (attribute.exists !== undefined ? (attribute.exists ? "exists" : "missing") : ["in", "contains", "min", "max"].find((name) => attribute[name] !== undefined) || "in");

export function openOverlayEditor({ overlays, controller, words: said, onChange }) {
  closeOverlayEditor();
  const { $ } = DV;
  const pane = controller.$root[0];
  const image = (overlays.of(controller) || { image: { headers: [], view: "stack" } }).image;

  // What was found, for the merge as it is saved, and what the reader makes of it.
  const opened = { personal: overlays.own("personal") || EMPTY(), org: overlays.own("org") || EMPTY() };
  const draft = structuredClone(opened);
  const why = (scope) => overlays.whyNot(scope);
  const canEdit = (scope) => scope !== "builtin" && why(scope) === "";
  const isChanged = (scope) => canEdit(scope) && !same(draft[scope], opened[scope]);
  let chosen = null; // { scope, id }
  let corner = "bl"; // where a value goes that is clicked
  let place = null; // of the value that is chosen
  let isSaving = false;
  let closed = false;
  let mayLeave = false;

  const setsNow = () => ({ org: draft.org.rules.length || draft.org.defaults === false ? draft.org : null, personal: why("personal") === "off" ? null : draft.personal });
  const looked = () => overlays.of(controller, setsNow());
  const rulesOf = (scope) => (scope === "builtin" ? DEFAULT_RULES.rules : draft[scope].rules);
  const rule = () => (chosen && rulesOf(chosen.scope).find(({ id }) => id === chosen.id)) || null;
  const isMine = () => !!rule() && canEdit(chosen.scope);

  // ---- the dialog ----
  const button = (cls, text, more = {}) => $("<button type='button'></button>").addClass(cls).text(text).attr(more);
  // What can be dragged is no <button>: browsers don't drag one.
  const grip = (cls, text, more = {}) =>
    $("<div role='button' tabindex='0'></div>").addClass(cls).text(text).attr(more).on("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      $(event.currentTarget).trigger("click");
    });
  const icon = (name, title) => $("<button type='button' class='btn btn-default btn-xs'></button>").attr({ title, "aria-label": title }).append($("<span aria-hidden='true'></span>").addClass(`glyphicon glyphicon-${name}`));
  $("#overlay-editor").remove();
  const $m = $(`<div class="modal" tabindex="-1" role="dialog" id="overlay-editor" aria-labelledby="oe-title"><div class="modal-dialog"><div class="modal-content">
    <div class="modal-header"><button type="button" class="close oe-close">&times;</button><h4 class="modal-title" id="oe-title"></h4></div>
    <div class="modal-body"><div class="oe-rules"></div><div class="oe-main"><div class="oe-rule"></div><div class="oe-picture"></div><div class="oe-value"></div></div><div class="oe-palette"></div></div>
    <div class="modal-footer"><div class="oe-said" role="alert" hidden></div><div class="oe-foot"></div></div></div></div></div>`);
  $m.find("#oe-title").text(t("Text on the images"));
  $m.find(".oe-close").attr("aria-label", t("Close"));
  $(DV.layerOf()).append($m);
  const [$rules, $rule, $picture, $value, $palette, $said, $foot] = [".oe-rules", ".oe-rule", ".oe-picture", ".oe-value", ".oe-palette", ".oe-said", ".oe-foot"].map((name) => $m.find(name));

  const say = (text, ...buttons) => $said.empty().append(document.createTextNode(text), ...buttons).prop("hidden", !text);
  // Drawn again with the keyboard where it was.
  const redraw = ($part, make) => {
    const focused = $part[0].contains(document.activeElement) ? document.activeElement.getAttribute("data-key") : null;
    $part.empty();
    make($part);
    if (focused) $part.find("[data-key]").filter((_, el) => el.getAttribute("data-key") === focused).first().trigger("focus");
  };
  const drawAll = () => [drawRules, drawRule, drawPicture, drawValue, drawPalette, drawFoot].forEach((draw) => draw());
  const changed = () => {
    say("");
    drawRules();
    drawPicture();
    drawFoot();
  };

  // ---- the rules ----
  const summary = ({ match = {} }) => {
    const parts = Object.entries(match).flatMap(([name, value]) => {
      if (name === "attributes") return value.map(({ tag }) => tagName(tag));
      return value.map((one) => (name === "views" ? viewName(one) : name === "study" ? roleName(one) : one));
    });
    return parts.join(", ") || t("Every image");
  };
  const choose = (scope, id) => {
    chosen = { scope, id };
    place = null;
    drawAll();
  };
  const freeName = (name) => {
    const taken = draft.personal.rules.concat(draft.org.rules).map((one) => one.name);
    let free = name;
    for (let n = 2; taken.includes(free); n += 1) free = `${name} (${n})`;
    return free;
  };
  const add = (scope, from) => {
    const { rules } = draft[scope];
    if (rules.length >= LIMITS.rules) return say(t("There is no room for more."));
    const made = { id: freeId(draft.personal.rules.concat(draft.org.rules)), name: freeName(ruleName(from)), match: structuredClone(from.match || {}), corners: structuredClone(from.corners || {}) };
    rules.unshift(made); // the first that fits is used
    choose(scope, made.id);
    return changed();
  };
  // A new rule is for what the pane shows, and starts with what its bottom left corner says now.
  const addNew = (scope) => {
    const modality = shownOf({ tag: "Modality" }, image);
    add(scope, { name: modality ? t("{modality} images", { modality }) : t("New rule"), match: modality ? { modalities: [modality] } : {}, corners: { bl: cornerNow("bl") } });
  };
  function drawRules() {
    redraw($rules, () => {
      const fits = (looked() || { fits: [] }).fits.map(({ rule: one, scope }) => `${scope} ${one.id}`);
      for (const scope of ["personal", "org", "builtin"]) {
        const rules = rulesOf(scope);
        if (scope === "org" && !rules.length && !canEdit("org")) continue;
        const $group = $("<section></section>").attr("data-scope", scope).appendTo($rules);
        $group.append($("<h5></h5>").text(scopeName(scope)));
        const reason = scope === "builtin" ? "" : { config: () => t("Set by this site: they can't be changed here."), "not-loaded": () => t("They could not be loaded: nothing can be saved."), "": () => "" }[why(scope)];
        if (reason && reason()) $group.append($("<p class='text-muted small'></p>").text(reason()));
        if (canEdit(scope)) {
          const $add = $("<select class='form-control input-sm oe-add'></select>").attr({ "data-key": `add ${scope}`, "aria-label": t("Add a rule") });
          $add.append(new Option(t("Add a rule..."), ""), new Option(t("New, for this image"), "new"));
          EXAMPLES.forEach((example, i) => $add.append(new Option(ruleName(example), String(i))));
          $add.on("change", () => ($add.val() === "new" ? addNew(scope) : add(scope, EXAMPLES[Number($add.val())])));
          $group.append($add);
        }
        const $list = $("<ul class='list-unstyled'></ul>").appendTo($group);
        for (const one of rules) {
          const isFitting = fits.includes(`${scope} ${one.id}`);
          const $one = button("oe-one", "", { "data-key": `rule ${scope} ${one.id}`, "aria-pressed": String(!!chosen && chosen.scope === scope && chosen.id === one.id) });
          $one.append($("<b dir='auto'></b>").text(ruleName(one)), $("<span dir='auto'></span>").text(summary(one)));
          if (one.locked) $one.append($("<span class='oe-tag'></span>").text(t("Locked")));
          if (isFitting) $one.append($("<span class='oe-tag oe-fits'></span>").text(t("Fits this image")));
          $one.on("click", () => choose(scope, one.id));
          $list.append($("<li></li>").append($one));
        }
      }
    });
  }

  // ---- the chosen rule ----
  const field = (label, $input) => $("<label class='oe-field'></label>").append($("<span></span>").text(label), $input);
  const input = (key, value, use, more = {}) =>
    $("<input type='text' class='form-control input-sm' autocomplete='off' dir='auto'>").attr({ "data-key": key, maxlength: LIMITS.text, ...more }).val(value).on("input", (event) => {
      use(plain(event.currentTarget.value));
      changed();
    });
  function drawRule() {
    redraw($rule, () => {
      const one = rule();
      if (!one) return void $rule.append($("<p class='text-muted'></p>").text(t("Add a rule, or choose one to see what it does. The first rule that fits an image and sets a corner is used.")));
      const { scope } = chosen;
      const mine = isMine();
      const $top = $("<div class='oe-top'></div>").appendTo($rule);
      $top.append(field(t("Name"), input("name", mine ? one.name || "" : ruleName(one), (text) => (text.trim() ? (one.name = text) : delete one.name), { disabled: mine ? null : true })));
      if (mine) {
        const list = draft[scope].rules;
        const at = list.indexOf(one);
        const move = (by) => () => {
          list.splice(at, 1);
          list.splice(at + by, 0, one);
          changed();
          drawRule();
        };
        $top.append(
          icon("arrow-up", t("Before the one above")).attr("data-key", "up").prop("disabled", at === 0).on("click", move(-1)),
          icon("arrow-down", t("After the one below")).attr("data-key", "down").prop("disabled", at === list.length - 1).on("click", move(1)),
          icon("trash", t("Delete this rule")).on("click", () => {
            list.splice(at, 1);
            chosen = place = null;
            changed();
            drawRule();
            drawValue();
            drawPalette();
          }),
        );
        if (scope === "org") {
          const $locked = $("<input type='checkbox' data-key='locked'>").prop("checked", !!one.locked).on("change", (event) => {
            if (event.currentTarget.checked) one.locked = true;
            else delete one.locked;
            changed();
          });
          $rule.append($("<label class='oe-check'></label>").append($locked, document.createTextNode(` ${t("Before every reader's own rules")}`)));
        }
      } else if (canEdit("personal")) {
        $top.append(button("btn btn-default btn-sm", t("Copy to my rules")).on("click", () => add("personal", one)));
      }
      drawConditions(one, mine);
    });
  }

  function drawConditions(one, mine) {
    const $list = $("<div class='oe-conditions'></div>").appendTo($rule);
    $list.append($("<span class='oe-label'></span>").text(t("Used for")));
    const match = one.match || {};
    if (mine) one.match = match; // the viewer's own rules are frozen
    if (!mine) return void $list.append($("<span dir='auto'></span>").text(summary(one)));
    const again = () => {
      changed();
      drawRule();
    };
    // Typed values count once they are right; until then the last right ones do.
    const line = (name, $what, drop) => $("<div class='oe-condition'></div>").append($("<span></span>").text(name), $what, icon("remove", t("Remove this condition")).on("click", () => (drop(), again()))).appendTo($list);
    for (const [name, value] of Object.entries(match)) {
      if (name === "attributes") {
        value.forEach((attribute, i) => line(CONDITIONS.attributes.name(), attributeInputs(attribute, i), () => (value.splice(i, 1), value.length || delete match.attributes)));
        continue;
      }
      const { all, name: label } = CONDITIONS[name];
      let $what;
      if (all) {
        $what = $("<span class='oe-checks'></span>");
        const choices = all();
        for (const role of value) if (!choices.some(([id]) => same(id, role))) choices.push([role, roleName(role)]);
        for (const [id, text] of choices) {
          const $box = $("<input type='checkbox'>").attr("data-key", `${name} ${JSON.stringify(id)}`).prop("checked", value.some((held) => same(held, id))).on("change", (event) => {
            const next = event.currentTarget.checked ? [...value, id] : value.filter((held) => !same(held, id));
            if (next.length) match[name] = next;
            else event.currentTarget.checked = true; // a condition without a value is none: the button takes it away
            again();
          });
          $what.append($("<label></label>").append($box, document.createTextNode(` ${text}`)));
        }
        if (name === "study") {
          const $word = $("<input type='text' class='form-control input-sm oe-word' data-key='study word'>").attr({ placeholder: t("Another word, such as baseline"), "aria-label": t("Another word, such as baseline"), maxlength: LIMITS.role });
          $word.on("change", () => {
            const word = $word.val().trim();
            if (word && !value.includes(word)) match.study = [...value, word];
            again();
          });
          $what.append($word);
        }
      } else {
        $what = input(name, value.join(", "), (text) => {
          const next = words(text);
          const isRight = next.length > 0 && next.length <= LIMITS.list && (name !== "sopClassUids" || next.every((uid) => /^[0-9.]{1,64}$/.test(uid)));
          $what.toggleClass("oe-wrong", !isRight);
          if (isRight) match[name] = next;
        }, { "aria-label": label(), maxlength: 2000 });
      }
      line(label(), $what, () => delete match[name]);
    }
    if (!Object.keys(match).length) $list.append($("<span></span>").text(t("Every image")));
    const $add = $("<select class='form-control input-sm oe-add-condition' data-key='add condition'></select>").attr("aria-label", t("Add a condition")).append(new Option(t("Add a condition..."), ""));
    for (const [name, { name: label }] of Object.entries(CONDITIONS)) if (name === "attributes" || !match[name]) $add.append(new Option(label(), name));
    $add.on("change", () => {
      const name = $add.val();
      const now = CONDITIONS[name].of ? shownOf({ tag: CONDITIONS[name].of }, image).split(",").map((word) => word.trim()).filter(Boolean) : [];
      if (name === "attributes") match.attributes = [...(match.attributes || []), { tag: "StationName", exists: true }];
      else if (name === "views") match.views = [image.view];
      else if (name === "study") match.study = [image.study ? image.study.role : "current"];
      else match[name] = now.length ? now : [{ modalities: "CT", sopClassUids: "1.2.840.10008.5.1.4.1.1.2", imageTypes: "ORIGINAL" }[name] || "CHEST"];
      again();
    });
    $list.append($add);
  }

  // Whether the image's own value may be filled in: of what tells kinds of images apart, never of one patient or person.
  const PERSONAL = ["OperatorsName", "PerformingPhysicianName", "ImageComments"];
  const isOfKind = (tag) => ["StationName", "InstitutionName"].includes(tag) || ATTRIBUTES.some((one) => one.tag === tag && one.group !== "Patient" && one.group !== "Study" && !PERSONAL.includes(tag));

  // A DICOM attribute as a condition: which, how it is compared, and with what.
  const isRightTag = (tag, creator) => readSet({ version: 1, rules: [{ id: "x", corners: { tl: [[{ tag, ...(creator ? { creator } : {}) }]] } }] }).problems.length === 0;
  function attributeInputs(attribute, i) {
    const test = testOf(attribute);
    const $what = $("<span class='oe-attribute'></span>");
    const $tag = input(`tag ${i}`, attribute.tag, (text) => {
      const isRight = isRightTag(text.trim(), attribute.creator);
      $tag.toggleClass("oe-wrong", !isRight);
      if (isRight) attribute.tag = text.trim();
    }, { list: "oe-tags", "aria-label": t("Attribute") });
    const $test = $("<select class='form-control input-sm'></select>").attr({ "data-key": `test ${i}`, "aria-label": t("Comparison") });
    for (const [name, label] of Object.entries(TESTS)) $test.append(new Option(label(), name));
    const keyOf = (name) => (name === "missing" ? "exists" : name);
    const set = (name, text) => {
      const number = Number(text);
      const list = words(text);
      const next = { exists: true, missing: false, min: number, max: number, in: list, contains: list }[name];
      const isRight = Array.isArray(next) ? next.length > 0 && next.length <= LIMITS.list : typeof next === "boolean" || (text.trim() !== "" && Number.isFinite(next));
      if (!isRight) return false;
      delete attribute[keyOf(test)]; // only the one that is shown: the attribute may have others
      attribute[keyOf(name)] = next;
      return true;
    };
    $test.val(test).on("change", () => {
      const name = $test.val();
      if (keyOf(name) !== keyOf(test) && attribute[keyOf(name)] !== undefined) {
        delete attribute[keyOf(test)]; // it has that one too, with its value
        changed();
        return drawRule();
      }
      const now = !isOfKind(attribute.tag) ? "" : shownOf({ tag: attribute.tag, ...(attribute.creator ? { creator: attribute.creator } : {}) }, image);
      set(name, name === "min" || name === "max" ? String(parseFloat(now) || 0) : now || "?");
      changed();
      drawRule();
    });
    $what.append($tag, $test);
    if (test !== "exists" && test !== "missing") {
      const $with = input(`with ${i}`, [].concat(attribute[test]).join(", "), (text) => $with.toggleClass("oe-wrong", !set(test, text)), { "aria-label": t("Value"), maxlength: 2000 });
      $what.append($with);
    }
    const others = ["in", "contains", "min", "max"].filter((name) => name !== test && attribute[name] !== undefined);
    if (others.length) $what.append($("<span class='text-muted small oe-also' dir='auto'></span>").text(others.map((name) => `${TESTS[name]()} ${[].concat(attribute[name]).join(", ")}`).join("; ")));
    return $what;
  }

  // ---- the picture of the pane ----
  // Of a value on the picture: what it says there, or its name where it says nothing.
  const wordsOf = (value) => {
    const isOwn = value.value !== undefined && VALUES[value.value].own;
    const shown = isOwn ? partText(pane, value.value) : shownOf(value, image, said);
    return { shown: shown && `${value.before || ""}${shown}${value.after || ""}`, name: nameOf(value) };
  };
  // What the pane says in a corner now, as values of a rule.
  function cornerNow(id) {
    const made = looked();
    if (!made) return [];
    const found = made.corners[id];
    const from = found.scope && made.fits.find((fit) => fit.scope === found.scope && fit.rule.id === found.rule);
    return from ? structuredClone(from.rule.corners[id]) : [];
  }
  const pen = document.createElement("canvas").getContext("2d");
  const widthOf = (text) => {
    pen.font = getComputedStyle(pane.querySelector(".viewport-hud")).font;
    return pen.measureText(text).width;
  };
  const isLong = (values) => widthOf(values.map((value) => wordsOf(value).shown).filter(Boolean).join(" · ")) > pane.clientWidth * SHARE - 12;

  const edit = (run) => {
    const next = run(rule());
    if (next === null) say(t("There is no room for it there."));
    else {
      if (next) place = next;
      changed();
    }
    drawPicture();
    drawValue();
  };
  // A value goes to a corner; one that the rule didn't set keeps what it says now.
  const putIn = (value, to) =>
    edit((one) => {
      if (!one.corners[to.corner]) {
        takeCorner(one, to.corner, cornerNow(to.corner));
        delete to.line;
      }
      corner = to.corner;
      return put(one, value, to);
    });
  let dragged = null; // the value that is dragged: one of the rule's, or a new one
  const canDrag = ($el, value) =>
    $el.attr("draggable", "true").on("dragstart", (event) => {
      dragged = value;
      const { dataTransfer } = event.originalEvent;
      dataTransfer.setData("text/plain", nameOf(value));
      dataTransfer.effectAllowed = "copyMove";
      $picture.addClass("oe-dragging");
    }).on("dragend", () => {
      dragged = null;
      $picture.removeClass("oe-dragging");
    });
  const canDrop = ($el, to) =>
    $el.on("dragover", (event) => {
      if (!dragged) return;
      event.preventDefault();
      event.stopPropagation();
      $el.addClass("oe-over");
    }).on("dragleave", () => $el.removeClass("oe-over")).on("drop", (event) => {
      if (!dragged) return;
      event.preventDefault();
      event.stopPropagation();
      const value = dragged;
      dragged = null;
      $picture.removeClass("oe-dragging");
      putIn(value, { ...to });
    });

  function drawPicture() {
    redraw($picture, () => {
      const one = rule();
      const mine = isMine();
      const made = looked();
      if (snapshot.el) $picture.append(snapshot.el);
      const longs = [];
      for (const id of CORNERS) {
        const isSet = !!one && !!one.corners[id];
        const $corner = $("<div class='oe-corner'></div>").attr({ "data-corner": id, role: "group", "aria-label": cornerName(id) }).toggleClass("oe-set", isSet).appendTo($picture);
        const $head = $("<div class='oe-corner-head'></div>").appendTo($corner);
        const $name = button("oe-corner-name", cornerName(id), { "data-key": `corner ${id}`, "aria-pressed": String(corner === id) }).on("click", () => {
          corner = id;
          drawPicture();
        });
        $head.append($name);
        if (mine) {
          const $set = $("<input type='checkbox'>").attr("data-key", `set ${id}`).prop("checked", isSet).on("change", (event) => {
            corner = id;
            place = null;
            if (event.currentTarget.checked) takeCorner(one, id, cornerNow(id));
            else delete one.corners[id];
            changed();
            drawValue();
          });
          $head.append($("<label class='oe-check'></label>").append($set, document.createTextNode(` ${t("In this rule")}`)));
        }
        if (mine) canDrop($corner, { corner: id });
        const lines = isSet ? one.corners[id] : cornerNow(id);
        if (!isSet && made && made.corners[id].rule) {
          const from = made.fits.find((fit) => fit.rule.id === made.corners[id].rule && fit.scope === made.corners[id].scope);
          if (lines.length) $corner.append($("<div class='oe-from' dir='auto'></div>").text(t("From: {name}", { name: ruleName(from.rule) })));
        }
        lines.forEach((values, line) => {
          if (mine && isSet) $corner.append(canDrop($("<div class='oe-gap'></div>"), { corner: id, line, isNew: true }));
          const $line = $("<div class='oe-line'></div>").appendTo($corner);
          if (mine && isSet) canDrop($line, { corner: id, line });
          values.forEach((value, index) => {
            const { shown, name } = wordsOf(value);
            const $chip = grip("oe-chip", shown || name, { title: name, dir: "auto", "data-key": `chip ${id} ${line} ${index}` }).toggleClass("oe-none", !shown);
            if (!mine || !isSet) $chip.attr("aria-disabled", "true").removeAttr("tabindex");
            else {
              const isChosen = !!place && place.corner === id && place.line === line && place.index === index;
              $chip.attr("aria-pressed", String(isChosen)).on("click", () => {
                place = { corner: id, line, index };
                corner = id;
                drawPicture();
                drawValue();
              }).on("keydown", (event) => {
                if (event.key !== "Delete" && event.key !== "Backspace") return;
                event.preventDefault();
                place = { corner: id, line, index };
                takeOut();
              });
              canDrop(canDrag($chip, value), { corner: id, line, index });
            }
            $line.append($chip);
          });
          if (isSet && isLong(values)) {
            longs.push(cornerName(id));
            $line.addClass("oe-long").attr("title", t("Long for this pane: it is cut there."));
          }
        });
        if (isSet && !lines.length) $corner.append($("<div class='oe-from'></div>").text(t("Empty")));
      }
      if (one && !(made && made.fits.some((fit) => fit.scope === chosen.scope && fit.rule.id === one.id))) $picture.append($("<p class='oe-warn oe-unfit'></p>").text(t("This rule isn't for this image, which may lack its values.")));
      if (longs.length) $picture.append($("<p class='oe-warn text-warning' role='status'></p>").text(t("A line is long for this pane and is cut there: {corners}", { corners: [...new Set(longs)].join(", ") })));
    });
  }
  // The image itself behind the corners, when the pane has one.
  const snapshot = { el: null, url: null };
  Promise.resolve()
    .then(() => controller.captureSnapshot())
    .then((picture) => {
      if (!picture || !picture.blob || closed) return;
      snapshot.url = URL.createObjectURL(picture.blob);
      snapshot.el = $("<img class='oe-image' alt=''>").attr("src", snapshot.url);
      $picture.prepend(snapshot.el);
    })
    .catch(() => {}); // the corners alone will do

  // ---- the chosen value ----
  const takeOut = () => {
    if (!place) return;
    remove(rule(), place);
    place = null;
    changed();
    drawValue();
  };
  function drawValue() {
    redraw($value, () => {
      const one = rule();
      const value = one && isMine() && place ? valueAt(one, place) : null;
      if (!value) {
        if (isMine()) $value.append($("<p class='text-muted small'></p>").text(t("Drag values to a corner, or click one on the right to add it to the chosen corner. Click a value in the picture to change it.")));
        return;
      }
      $value.append($("<b dir='auto'></b>").text(value.text !== undefined ? t("Fixed text") : nameOf(value)));
      const $fields = $("<div class='oe-fields'></div>").appendTo($value);
      const text = (label, key) => $fields.append(field(label, input(`value ${key}`, value[key] || "", (typed) => (typed ? (value[key] = typed) : delete value[key]), { maxlength: LIMITS.around })));
      const number = (label, key, low, high) => {
        const $number = $("<input type='number' class='form-control input-sm'>").attr({ "data-key": `value ${key}`, min: low, max: high }).val(value[key] ?? "").on("input", (event) => {
          const typed = event.currentTarget.value;
          const next = Number(typed);
          if (typed === "") delete value[key];
          else if (Number.isInteger(next) && next >= low && next <= high) value[key] = next;
          changed();
        });
        $fields.append(field(label, $number));
      };
      if (value.text !== undefined) {
        $fields.append(field(t("Text"), input("value text", value.text, (typed) => typed.trim() && (value.text = typed))));
      } else {
        text(t("Before"), "before");
        text(t("After"), "after");
      }
      if (value.tag !== undefined) {
        number(t("Decimals"), "decimals", 0, 6);
        number(t("Most characters"), "max", 1, LIMITS.text);
      }
      const $moves = $("<div class='oe-moves'></div>").appendTo($value);
      for (const [way, title] of [["left", t("Move left")], ["right", t("Move right")], ["up", t("Move up")], ["down", t("Move down")]]) {
        $moves.append(icon(`arrow-${way}`, title).attr("data-key", `move ${way}`).on("click", () =>
          edit((now) => {
            // A corner that the rule didn't set keeps what it says now.
            const trial = step(structuredClone(now), place, way);
            if (trial && !now.corners[trial.corner]) takeCorner(now, trial.corner, cornerNow(trial.corner));
            const next = step(now, place, way);
            if (next) corner = next.corner;
            return next || place;
          })));
      }
      $moves.append(icon("trash", t("Take it out")).on("click", takeOut));
      if (value.value && VALUES[value.value].stays) $value.append($("<p class='text-muted small'></p>").text(t("The viewer always shows this one. Without a place in a rule it is where the viewer has it.")));
    });
  }

  // ---- what a line can have ----
  let sought = "";
  function drawPalette() {
    redraw($palette, () => {
      if (!isMine()) return;
      const $list = $("<div class='oe-choices'></div>");
      const $seek = $("<input type='search' class='form-control input-sm' data-key='seek'>").attr({ placeholder: t("Find a value"), "aria-label": t("Find a value") }).val(sought).on("input", (event) => {
        sought = event.currentTarget.value;
        fill();
      });
      const choice = (value, name, now) => {
        const make = () => structuredClone(value);
        const $one = grip("oe-choice", "", { "data-key": `choice ${JSON.stringify(value)}`, title: name }).append($("<span></span>").text(name), $("<span class='oe-now' dir='auto'></span>").text(now));
        return canDrag($one, value).on("dragstart", () => (dragged = make())).on("click", () => putIn(make(), { corner }));
      };
      const fill = () => {
        $list.empty();
        const seek = sought.trim().toLowerCase();
        const has = (...texts) => texts.some((text) => text.toLowerCase().includes(seek));
        const section = (title, items) => items.length && $list.append($("<h5></h5>").text(title), ...items);
        const isSlide = image.view === "slide";
        section(t("Calculated"), Object.keys(VALUES).filter((id) => (isSlide || !VALUES[id].slide) && has(valueName(id))).map((id) => choice({ value: id }, valueName(id), wordsOf({ value: id }).shown)));
        const tags = ATTRIBUTES.filter(({ tag, hex }) => has(tag, tagName(tag), hex));
        section(t("DICOM header"), tags.map(({ tag }) => choice({ tag }, tagName(tag), shownOf({ tag }, image, said))));
        const typed = sought.trim();
        if (typed && !tags.some(({ tag }) => tag === typed) && isRightTag(typed)) section(t("Another attribute"), [choice({ tag: typed }, tagName(typed), shownOf({ tag: typed }, image, said))]);
      };
      const $text = $("<input type='text' class='form-control input-sm' data-key='fixed' dir='auto'>").attr({ "aria-label": t("Fixed text"), placeholder: t("Fixed text"), maxlength: LIMITS.text });
      const addText = () => {
        const text = plain($text.val()).trim();
        if (!text) return;
        $text.val("");
        putIn({ text }, { corner });
      };
      $text.on("keydown", (event) => event.key === "Enter" && (event.preventDefault(), addText()));
      $palette.append($seek, $list, $("<div class='oe-fixed'></div>").append($text, button("btn btn-default btn-sm", t("Add")).on("click", addText)), $("<p class='text-muted small'></p>").text(t("Rules are for every patient: don't type a patient's data.")));
      fill();
    });
  }

  // ---- the foot ----
  const group = () => (chosen && chosen.scope === "org" && canEdit("org") ? "org" : "personal");
  const save = async (scope, options) => {
    if (isSaving) return;
    isSaving = true;
    drawFoot();
    say("");
    const sent = structuredClone(draft[scope]);
    try {
      const kept = await overlays.save(scope, sent, opened[scope], options);
      if (closed) return;
      // What was changed while it was being saved stays, unsaved.
      draft[scope] = same(draft[scope], sent) ? structuredClone(kept) : mergeSets(sent, draft[scope], kept).set;
      opened[scope] = structuredClone(kept);
      if (!isChanged("personal") && !isChanged("org")) return leave();
      drawAll();
    } catch (error) {
      if (closed) return;
      if (error && error.code === "changed") sayChanged(scope, error);
      else {
        console.warn("[viewer] the rules of the text on the images were not saved:", error && error.message ? error.message : error);
        say(error && error.code === "not-allowed" ? t("Not saved: these rules can't be changed here.") : error && error.code === "not-valid" ? t("Not saved: {reason}", { reason: error.message }) : t("Not saved. Your changes are still here: try again."));
      }
    } finally {
      isSaving = false;
      if (!closed) drawFoot();
    }
  };
  // Someone else, or another window, changed a rule that was changed here too.
  function sayChanged(scope, { rules: ids, current }) {
    const nameFor = (id) => [...draft[scope].rules, ...current.rules].find((one) => one.id === id);
    const names = ids.map((id) => (nameFor(id) || {}).name || id).join(", ");
    say(
      `${t("Changed elsewhere meanwhile: {names}.", { names })} `,
      button("btn btn-default btn-sm", t("Keep mine")).on("click", () => save(scope, { insist: true })),
      " ",
      button("btn btn-default btn-sm", t("Use theirs")).on("click", () => {
        const theirs = { ...draft[scope], rules: draft[scope].rules.filter((one) => !ids.includes(one.id)) };
        const before = { ...opened[scope], rules: opened[scope].rules.filter((one) => !ids.includes(one.id)) };
        draft[scope] = mergeSets(before, theirs, current).set;
        opened[scope] = structuredClone(current);
        chosen = place = null;
        say("");
        drawAll();
      }),
    );
  }
  function drawFoot() {
    redraw($foot, () => {
      const canSave = (scope) => isChanged(scope) && !isSaving;
      const isAny = canEdit("personal") || canEdit("org");
      $foot.append(button("btn btn-default btn-sm oe-export", t("Export"), { title: t("Rules as a file: {name}", { name: scopeName(group()) }) }).prop("disabled", !draft[group()].rules.length).on("click", exportRules));
      if (isAny) $foot.append(button("btn btn-default btn-sm oe-import", t("Import...")).on("click", () => $file.trigger("click")));
      $foot.append($("<span class='oe-space'></span>"), button("btn btn-default btn-sm oe-cancel", isAny ? t("Cancel") : t("Close")).on("click", () => askLeave()));
      if (canEdit("org")) $foot.append(button("btn btn-default btn-sm oe-save-org", t("Save for the organization"), { "data-key": "save org" }).prop("disabled", !canSave("org")).on("click", () => save("org")));
      if (canEdit("personal")) $foot.append(button("btn btn-primary btn-sm oe-save", t("Save"), { "data-key": "save", title: t("For you, wherever you sign in or on this computer") }).prop("disabled", !canSave("personal")).on("click", () => save("personal")));
    });
  }
  const exportRules = () => globalThis.DVHangingFiles.download({ name: "overlay-rules.json", bytes: JSON.stringify(draft[group()], null, 2), type: "application/json" });
  const $file = $("<input type='file' class='oe-file' accept='.json,application/json'>").css("display", "none").appendTo($m);
  $file.on("change", async () => {
    const [file] = $file[0].files;
    $file.val("");
    if (!file) return;
    const scope = canEdit(group()) ? group() : "org";
    let read = { set: null };
    try {
      if (file.size <= MOST_BYTES) read = readSet(JSON.parse(await file.text()));
    } catch {
      /* not a file of rules */
    }
    if (closed) return;
    if (!read.set || !read.set.rules.length) return void say(t("This file has no rules of the text on the images."));
    const rules = read.set.rules.map(({ scope: _, locked, ...one }) => ({ ...one, ...(locked && scope === "org" ? { locked } : {}) }));
    const { set } = mergeSets(null, { version: 1, ...(read.set.defaults === false ? { defaults: false } : {}), rules }, draft[scope]);
    if (set.rules.length > LIMITS.rules) return void say(t("There is no room for more."));
    const isOff = set.defaults === false && draft[scope].defaults !== false;
    draft[scope] = set;
    choose(scope, rules[0].id);
    changed();
    const added = tn("{n} rule was imported. Save to keep it.", "{n} rules were imported. Save to keep them.", rules.length);
    read.problems.forEach((text) => console.warn(`[viewer] ${file.name}: ${text}`));
    say([added, isOff && t("The viewer's own text on the images is switched off by this file."), read.problems.length && t("Some of the file can't be used.")].filter(Boolean).join(" "));
  });

  // ---- leaving ----
  const leave = () => {
    mayLeave = true;
    $m.modal("hide");
  };
  const askLeave = () => {
    if (!isChanged("personal") && !isChanged("org")) return leave();
    return say(`${t("Your changes are not saved.")} `, button("btn btn-default btn-sm oe-discard", t("Discard them")).on("click", leave), " ", button("btn btn-default btn-sm", t("Go on")).on("click", () => say("")));
  };
  const end = () => {
    if (closed) return;
    closed = true;
    offConfig();
    offRules();
    if (snapshot.url) URL.revokeObjectURL(snapshot.url);
    $m.remove();
    if (open && open.$m === $m) open = null;
  };
  $m.find(".oe-close").on("click", () => askLeave());
  $m.on("hide.bs.modal", (event) => {
    if (mayLeave || event.target !== $m[0]) return;
    event.preventDefault();
    askLeave();
  });
  $m.on("hidden.bs.modal", end);
  $m.on("keydown", (event) => event.stopPropagation()); // the viewer's keys are on the document
  $m.on("keyup.oe", (event) => event.key === "Escape" && !mayLeave && askLeave());
  // Switched off, or given by the host, while it is open.
  const offConfig = onChange(() => {
    if (closed) return;
    if (why("personal") === "off") return void leave();
    drawAll();
  });
  // Changed elsewhere: what the reader hasn't touched follows at once, the rest is asked about as it is saved.
  const offRules = overlays.on(({ scope, source, set }) => {
    if (closed || source !== "store" || isChanged(scope)) return;
    opened[scope] = structuredClone(set || EMPTY());
    draft[scope] = structuredClone(opened[scope]);
    if (chosen && !rule()) chosen = place = null;
    drawAll();
  });
  open = {
    $m,
    close() {
      mayLeave = true;
      $m.modal("hide");
      end();
    },
  };

  const $tags = $("<datalist id='oe-tags'></datalist>").appendTo($m);
  for (const { tag } of ATTRIBUTES) $tags.append($("<option></option>").val(tag));
  const first = (looked() || { fits: [] }).fits.find(({ scope }) => scope === "personal");
  if (first) chosen = { scope: "personal", id: first.rule.id };
  drawAll();
  $m.modal({ backdrop: "static", keyboard: false });
}
