// An extension of the viewer (docs/viewer.md "Extensions"): the reader writes notes about images, sees where there are
// some, goes back to an image, and is asked before they are lost. It uses every place an extension can add to.
//
//   mount(element, { ..., extensions: [notes({ send })] })
//     send(notes) -> Promise: where the host keeps them. [{ text, reference, picture? }]

const PANEL_STYLE = `
  form { display: flex; gap: 4px; padding: 8px; }
  input { flex: 1; min-width: 0; }
  ul { margin: 0; padding: 0 8px; list-style: none; }
  li button { width: 100%; margin-bottom: 4px; text-align: left; }
`;

export function notes({ send }) {
  return {
    id: "example.notes",
    activate({ session, signal }) {
      let list = []; // [{ text, reference, picture }]
      let sent = true;
      let panel = null; // the panel's elements, while it is there

      const of = ({ study, series }) =>
        list.filter(({ reference: at }) => at.study === study && (!series || at.series === series));
      const count = (ref) => {
        const n = of(ref).length;
        return n ? `${n} ${n === 1 ? "note" : "notes"}` : null;
      };

      async function add() {
        const { study, series, sop, frame, window } = session.view.state();
        const reference = { study, series, sop, frame, window };
        const note = { text: panel.input.value.trim() || "Look again", reference };
        list = [...list, note];
        sent = false;
        panel.input.value = "";
        show();
        // null where the host's config doesn't allow pictures.
        note.picture = await session.view.capture();
      }

      function show() {
        if (!panel) return;
        panel.list.replaceChildren(
          ...list.map(({ text, reference }) => {
            const item = document.createElement("li");
            const button = item.appendChild(document.createElement("button"));
            button.textContent = text;
            button.addEventListener("click", () => session.view.open(reference));
            return item;
          }),
        );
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
        when: () => !sent,
        run: async () => {
          await send(list);
          sent = true;
        },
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
          el.innerHTML = `<form><input placeholder="A note" aria-label="A note"><button>Add</button></form><ul></ul>`;
          panel = { input: el.querySelector("input"), list: el.querySelector("ul") };
          el.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            add();
          });
          show();
        },
        unmount() {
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

      const ask = () => (sent ? true : "The notes have not been sent.");
      session.before("close", ask);
      session.before("change-study", ask);

      // Whatever the extension has running of its own ends with the session.
      signal.addEventListener("abort", () => {
        list = [];
      });
    },
  };
}
