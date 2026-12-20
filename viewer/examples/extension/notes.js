// An extension of the viewer (docs/viewer.md "Extensions"): the reader writes notes about images, sees where there are
// some, goes back to an image as it was shown, and is asked before they are lost. It uses every place an extension can
// add to.
//
//   mount(element, { ..., extensions: [notes({ send })] })
//     send(notes) -> Promise: where the host keeps them. [{ text, reference, picture? }]

const PANEL_STYLE = `
  form { display: flex; gap: 4px; padding: 8px; }
  input { flex: 1; min-width: 0; }
  ul { margin: 0; padding: 0 8px; list-style: none; }
  p { margin: 0; padding: 0 8px 8px; }
  li button { width: 100%; margin-bottom: 4px; text-align: left; }
  li button[aria-current="true"] { font-weight: bold; }
`;

export function notes({ send }) {
  return {
    id: "example.notes",
    activate({ session, signal }) {
      let list = []; // [{ text, reference, picture? }]; a change makes a new one
      let kept = list; // the one the host has
      let sending = false;
      let problem = "";
      let panel = null; // the panel's elements, while it is there
      let unfollow = null; // ends following the view, while the panel is there

      const of = ({ study, series }) =>
        list.filter(({ reference: at }) => at.study === study && (!series || at.series === series));
      const count = (ref) => {
        const n = of(ref).length;
        return n ? `${n} ${n === 1 ? "note" : "notes"}` : null;
      };

      async function add() {
        const reference = session.view.state();
        const note = { text: panel.input.value.trim() || "Look again", reference };
        list = [...list, note];
        panel.input.value = "";
        show();
        // null when the pane shows another image by now, and where the host's config doesn't allow pictures.
        const picture = await session.view.capture(reference);
        if (picture) list = list.map((other) => (other === note ? { ...note, picture } : other));
      }

      // A host that can't be reached is no error of the extension's: what `run` throws would switch it off, and the
      // notes would go with it.
      async function sendAll() {
        const now = list;
        sending = true;
        problem = "";
        show();
        try {
          await send(now);
          kept = now; // what was added meanwhile isn't in it
        } catch {
          problem = "The notes could not be sent. They are still here: try again.";
        }
        sending = false;
        show();
      }

      // The whole view is in the reference: the zoom, a plane, a 3D camera.
      async function goTo(reference) {
        problem = "";
        const onMissing = (parts) => {
          problem = `Not as it was: ${parts.join(", ")}.`;
        };
        const shown = await session.view.open(reference, { onMissing });
        if (!shown) problem = "The image is not in an open study.";
        show();
      }

      // The notes of the image that is shown stand out.
      function mark() {
        const now = session.view.state();
        [...panel.list.querySelectorAll("button")].forEach((button, i) => {
          const { sop } = list[i].reference;
          button.setAttribute("aria-current", String(!!sop && !!now && now.sop === sop));
        });
      }

      function show() {
        if (!panel) return;
        panel.problem.textContent = problem;
        panel.list.replaceChildren(
          ...list.map(({ text, reference }) => {
            const item = document.createElement("li");
            const button = item.appendChild(document.createElement("button"));
            button.textContent = text;
            button.addEventListener("click", () => goTo(reference));
            return item;
          }),
        );
        mark();
      }

      session.commands.register({
        id: "add",
        title: "Add a note",
        icon: "pencil",
        shortcut: "N",
        when: () => !!session.view.state()?.sop,
        run: add,
      });
      session.commands.register({
        id: "send",
        title: "Send the notes",
        icon: "send",
        when: () => list !== kept && !sending,
        run: sendAll,
      });
      session.toolbar.add({ command: "add", group: "notes" });
      session.toolbar.add({ command: "send", group: "notes", order: 1 });
      session.paneMenu.add({ command: "add" });

      // The element is in a shadow root: the styles are the panel's own, and the viewer's don't reach it.
      session.panels.add({
        id: "notes",
        title: "Notes",
        side: "right",
        resizable: true,
        mount(el) {
          const styles = new CSSStyleSheet();
          styles.replaceSync(PANEL_STYLE);
          el.getRootNode().adoptedStyleSheets = [styles];
          el.innerHTML = `<form><input placeholder="A note" aria-label="A note"><button>Add</button></form>
            <p role="status"></p><ul></ul>`;
          const [input, status, items] = ["input", "p", "ul"].map((name) => el.querySelector(name));
          panel = { input, problem: status, list: items };
          el.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            add();
          });
          // It ends with the study, and the panel is mounted again for the next one.
          unfollow = session.on("view-changed", mark);
          show();
        },
        unmount() {
          unfollow();
          panel = null;
        },
      });

      session.badges.add({ target: "series", text: (ref) => (of(ref).length ? String(of(ref).length) : null) });
      session.badges.add({ target: "study", text: count });
      session.badges.add({
        target: "pane",
        text: (pane) => (list.some(({ reference: at }) => at.sop && at.sop === pane.sop) ? "Noted" : null),
      });
      session.overlay.add({ corner: "bl", text: (pane) => count(pane) });

      const ask = () => (list === kept ? true : "The notes have not been sent.");
      session.before("close", ask);
      session.before("change-study", ask);

      // Whatever the extension has running of its own ends with the session.
      signal.addEventListener("abort", () => {
        list = [];
      });
    },
  };
}
