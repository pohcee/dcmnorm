// What the panels of the start screen's sources, and the status bar's line of an open study, are made of.
import "../viewer/i18n.js";

const { t, tn } = globalThis.DVI18n;

export const element = (name, className, text) => Object.assign(document.createElement(name), className ? { className } : {}, text ? { textContent: text } : {});
const numbers = (digits) => new Intl.NumberFormat(globalThis.DVI18n.language(), { maximumFractionDigits: digits });
/** "93 MB", "1.4 GB", "530 kB" */
export function sizeText(bytes) {
  const [unit, name, digits] = bytes >= 1e9 ? [1e9, "GB", 1] : bytes >= 1e6 ? [1e6, "MB", 0] : [1e3, "kB", 0];
  return `${numbers(digits).format(bytes / unit)} ${name}`;
}

export function linkTo(href, text) {
  return Object.assign(element("a", "", text), { href, target: "_blank", rel: "noopener noreferrer" });
}
export function button(text, press, className = "btn btn-default btn-xs") {
  const made = Object.assign(element("button", className, text), { type: "button" });
  if (press) made.addEventListener("click", press);
  return made;
}

let count = 0; // of the fields, for the ids

export function labelled(name, control) {
  count += 1;
  control.id = `dv-search-${count}`;
  const label = element("label", "", name);
  label.htmlFor = control.id;
  const field = element("div", "dv-search-field");
  field.append(label, control);
  return field;
}
export const textField = (type = "text", more = {}) => Object.assign(element("input", "form-control"), { type, autocomplete: "off", spellcheck: false, ...more });
export const submitButton = (text) => Object.assign(element("button", "btn btn-primary", text), { type: "submit" });
export function statusLine() {
  const status = element("p", "dv-search-status");
  status.setAttribute("role", "status");
  return status;
}

export function select(options) {
  const made = element("select", "form-control");
  fill(made, options);
  return made;
}
/** options: [[value, text]], after those there are. The one that is chosen stays. */
export function fill(control, options) {
  const { value } = control;
  control.append(...options.map(([id, text]) => Object.assign(element("option", "", text), { value: id })));
  if (value) control.value = value;
}

/** A row of a list, pressed to open it. corner: at the right of the name. facts and size: the second line's. */
export function rowOf({ name, corner = "", facts = [], size = [], study }, press) {
  const row = button("", press, "dv-search-row");
  const joined = (parts) => parts.filter(Boolean).join(" · ");
  row.append(
    element("span", "dv-search-name", name), element("span", "dv-search-corner", corner), element("span", "dv-search-facts", joined(facts)), element("span", "dv-search-size", joined(size)),
  );
  if (study) row.dataset.study = study;
  return row;
}

/** What a list of studies says of itself. */
export const countText = (shown, isMore) => (!shown ? t("No study was found.") : isMore ? tn("The first {n} study", "The first {n} studies", shown) : tn("{n} study", "{n} studies", shown));

/**
 * What an open study says after where it is from: the series that are held back, what went wrong, and the sign-in when it has run out.
 * storage: fileStudies()'s. state: its onState's. access: access.js's, or null.
 */
export function stateParts(storage, { held, problem }, access = null) {
  const parts = [];
  if (held.length) {
    const more = element("details", "dv-credit-held");
    const all = element("div", "dv-credit-list");
    all.append(...held.map(({ series, name, modality, bytes }) => button(t("Load {name} ({size})", { name: name === modality ? modality : `${modality} ${name}`, size: sizeText(bytes) }), () => storage.load(series))));
    more.append(element("summary", "", t("Large series not loaded: {count}", { count: held.length })), all);
    parts.push(more);
  }
  if (access && access.isNeeded) {
    const said = element("span", "dv-credit-problem", `${t("Your sign-in has ended.")} `);
    said.setAttribute("role", "alert");
    said.append(button(t("Sign in again"), () => access.signIn().catch(() => {})));
    parts.push(said);
  } else if (problem) {
    const said = element("span", "dv-credit-problem", `${problem} `);
    said.setAttribute("role", "alert");
    said.append(button(t("Try again"), () => storage.listAgain()));
    parts.push(said);
  }
  return parts;
}

/**
 * The panel of a source that may need a sign-in: show() draws what is behind it, at once where nothing is to be asked of the reader.
 * onEnd: the panel's signal.
 */
export function behindSignIn(root, access, signal, show) {
  if (!access.auth) return show();
  const gate = element("div", "dv-search-sign-in");
  const status = statusLine();
  const press = button(access.auth.label || t("Sign in"), async () => {
    press.disabled = true;
    status.textContent = t("Waiting for the sign-in...");
    try {
      await access.signIn(signal);
    } catch (error) {
      if (!signal.aborted) status.textContent = `${t("The sign-in didn't work.")} (${error.message})`;
    }
    press.disabled = false;
  }, "btn btn-primary");
  gate.append(press, status);
  const drawn = () => (gate.hidden = !access.isNeeded);
  gate.hidden = true;
  root.prepend(gate);
  const off = access.subscribe(drawn);
  signal.addEventListener("abort", off, { once: true });
  // Asks nothing of the reader: it only says whether there is something to ask.
  access.headers(signal).then(() => {
    drawn();
    if (!signal.aborted) show();
  }, (error) => {
    if (signal.aborted) return;
    gate.hidden = false;
    status.textContent = `${t("The sign-in didn't work.")} (${error.message})`;
  });
}
