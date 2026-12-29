/**
 * StudyPatientBox - in the list of studies, on a study whose patient's details aren't the open study's
 * (hanging-protocol.js otherDetails): the button that says so, and the box it opens with each of them as either study has
 * it. One box for the list. It opens while a mouse is over the button and while the keyboard is on it; a press keeps it
 * until the next one, a press elsewhere or Escape. The button is the list's (series-panel.js) and stays the same element
 * while the study is listed, so whatever arrives leaves the focus and an open box as they are.
 */
(function (DV) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

const ID = "study-patient-box";
const CLOSE_MS = 250; // for a mouse on its way from the button to the box

const labelOf = (name) =>
  ({ PatientID: t("Patient ID"), IssuerOfPatientID: t("issuer of the Patient ID"), PatientBirthDate: t("birth date"), PatientName: t("name") })[name];

// otherDetails' items -> [{label, open, other}], each value {text, isMissing}.
function patientRows(items, formatDate) {
  return items.map(({ name, kind, open, other }) => {
    const said = (value, missing) => ({ text: value ? (name === "PatientBirthDate" && formatDate(value)) || value : missing, isMissing: !value });
    // No header of the open study is here yet: what it says isn't known.
    return { label: labelOf(name), open: said(open, kind === "news" ? t("Not known") : t("Not given")), other: said(other, t("Not given")) };
  });
}

class StudyPatientBox {
  constructor() {
    this._details = new WeakMap(); // button -> what it tells
    this._at = null; // the open box: {button, box, painted, isKept, end}
    this._timer = null;
  }

  wire(button) {
    button.addEventListener("pointerenter", (event) => {
      if (event.pointerType !== "touch" && !(this._at && this._at.isKept)) this._open(button);
    });
    button.addEventListener("pointerleave", () => this._leave());
    button.addEventListener("focus", () => {
      if (button.matches(":focus-visible")) this._open(button);
    });
    button.addEventListener("blur", () => this._leave());
    button.addEventListener("click", () => {
      if (this._isAt(button) && this._at.isKept) return this.close();
      this._open(button);
      if (this._at) this._at.isKept = true;
    });
  }

  // What `button` tells from now on: otherDetails', or null for nothing.
  show(button, details) {
    this._details.set(button, details);
    button.hidden = !details;
    if (!details) {
      if (this._isAt(button)) this.close();
      return;
    }
    // Before a header of the open study is here nothing is known to differ.
    const text = details.differs ? t("Patient details differ") : t("Check patient details");
    const label = button.querySelector(".study-panel-warning-text");
    if (label.textContent !== text) label.textContent = text;
    if (this._isAt(button)) this._paint();
  }

  close() {
    clearTimeout(this._timer);
    if (!this._at) return;
    const { button, box, end } = this._at;
    this._at = null;
    end();
    box.remove();
    button.setAttribute("aria-expanded", "false");
    button.removeAttribute("aria-describedby");
  }

  _isAt(button) {
    return !!this._at && this._at.button === button;
  }

  _open(button) {
    clearTimeout(this._timer);
    if (this._isAt(button) || !this._details.get(button)) return;
    this.close();
    const box = document.createElement("div");
    box.id = ID;
    box.className = "study-patient-box";
    box.addEventListener("pointerenter", () => clearTimeout(this._timer));
    box.addEventListener("pointerleave", () => this._leave());
    this._at = { button, box, painted: "", isKept: false, end: this._listen(button, box) };
    DV.layerOf().appendChild(box);
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-describedby", ID);
    this._paint();
  }

  // The mouse or the keyboard left: the box goes, unless it is kept or the other one is still there.
  _leave() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      const at = this._at;
      if (!at || at.isKept || at.button.matches(":hover, :focus-visible") || at.box.matches(":hover")) return;
      this.close();
    }, CLOSE_MS);
  }

  // -> what ends it all.
  _listen(button, box) {
    const press = (event) => {
      const path = event.composedPath();
      if (!path.includes(button) && !path.includes(box)) this.close();
    };
    const key = (event) => {
      if (event.key !== "Escape" || !DV.eventElement(event)) return;
      // Only the box: not the list of studies on a phone, nor what is being drawn.
      event.preventDefault();
      event.stopPropagation();
      this.close();
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key, true);
    // Beside the button wherever that goes (the list scrolls, or what is above it opens); gone when that isn't seen.
    let placed = "";
    let frame = null;
    const follow = () => {
      if (!button.isConnected) return this.close();
      const { left, top, bottom } = button.getBoundingClientRect();
      const { width, height } = box.getBoundingClientRect();
      const seen = DV.seenBox();
      const now = [left, top, bottom, width, height, ...Object.values(seen)].join(" ");
      if (now !== placed) {
        placed = now;
        const isBelow = bottom + 2 + height + 4 <= seen.bottom || top - 2 - height < seen.top;
        DV.placeAt(box, left + 8, isBelow ? bottom + 2 : top - 2 - height);
      }
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    const observer = new IntersectionObserver((entries) => {
      if (!entries[entries.length - 1].isIntersecting) this.close();
    });
    observer.observe(button);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", key, true);
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }

  // The details as they are now; nothing is touched where the box has them.
  _paint() {
    const { button, box } = this._at;
    const rows = patientRows(this._details.get(button).items, (date) => DVDateFormat.format(date));
    const painted = JSON.stringify(rows);
    if (painted === this._at.painted) return;
    this._at.painted = painted;
    const make = (tag, parent, text = "") => {
      const el = parent.appendChild(document.createElement(tag));
      el.textContent = text;
      return el;
    };
    const table = document.createElement("table");
    const head = make("tr", make("thead", table));
    make("td", head);
    for (const text of [t("Open study"), t("This study")]) make("th", head, text).scope = "col";
    const body = make("tbody", table);
    for (const { label, open, other } of rows) {
      const row = make("tr", body);
      make("th", row, label).scope = "row";
      for (const { text, isMissing } of [open, other]) {
        const value = make("span", make("td", row), text);
        value.dir = "auto";
        value.classList.toggle("is-missing", isMissing);
      }
    }
    box.replaceChildren(table);
  }
}
StudyPatientBox.ID = ID;

if (typeof module !== "undefined" && module.exports) module.exports = { patientRows };
// What other files use.
Object.assign(DV, { StudyPatientBox });
})((globalThis.DV = globalThis.DV || {}));
