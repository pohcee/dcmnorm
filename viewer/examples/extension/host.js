// A host's page with the viewer and an extension of its own.
import { mount } from "../../src/index.js";
import { notes } from "./notes.js";

await mount(document.querySelector("#viewer"), {
  extensions: [notes({ send: async (list) => console.log("to be kept:", list) })],
});
