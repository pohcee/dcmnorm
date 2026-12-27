// A host's page that has images labeled: what to do is the task below, the reader works in the viewer, a model may suggest labels
// first, and the page keeps the result. A host has a server for that; this page has the browser's storage.
import { mount } from "../../src/index.js";
import { FileListProvider } from "../../src/core/providers/index.js";
import { labeling } from "../../src/labeling/index.js";
import { httpModel } from "../../src/model/index.js";
import { makeImages, STUDY } from "./images.js";
import { spotFinder } from "./spot-finder.js";

const $ = (id) => document.getElementById(id);
const KEPT = "dcmnorm-labeling-demo";

const task = {
  id: "demo-spots",
  version: 2,
  title: "Find the round spots",
  instructions: "Mark every bright, round spot in the two dark areas, and paint the dark areas. Thin lines are not spots.",
  steps: [
    { title: "Judge the image", text: "Say whether it can be used.", questions: ["quality", "reason"] },
    { title: "Mark the spots", text: "Choose the label and draw around each spot. Move it by its edge. An image may have none.", labels: ["spot"] },
    { title: "Paint the dark areas", text: "Choose Dark area and paint with the brush, or let the model suggest it and correct that: it leaves out the spots, which belong to the area.", labels: ["area"] },
    { title: "Go on", text: "Look at each suggestion, then choose Done, next." },
  ],
  labels: [
    { id: "spot", name: "Round spot", description: "Bright, and as wide as it is high", shape: "ellipse", color: "#4fc3f7" },
    { id: "unsure", name: "Not sure", description: "For a second reader", shape: "rect", color: "#ffb74d" },
    { id: "area", name: "Dark area", description: "Both of them, painted, with all that is inside", shape: "mask", color: "#81c784" },
  ],
  questions: [
    { id: "quality", text: "How is the image?", type: "choice", options: [{ value: "good", name: "Good" }, { value: "limited", name: "Limited" }, { value: "unusable", name: "Not usable" }] },
    { id: "reason", text: "What is wrong with it?", type: "text", when: { question: "quality", is: ["limited", "unusable"] } },
  ],
};

// The key of a model belongs on your server, which gets the pictures and the instructions and asks the model.
const ask = (request, options) => {
  if ($("model").value === "demo") return spotFinder(request);
  if (!$("url").value) throw Object.assign(new Error("give the address of your server first"), { retry: false });
  return httpModel({ url: $("url").value, credentials: "omit" })(request, options);
};

const work = labeling({
  task,
  load: async () => JSON.parse(localStorage.getItem(KEPT)),
  save: async (result) => localStorage.setItem(KEPT, JSON.stringify(result)),
  submit: async (result) => showResult(result),
  model: { get name() { return $("model").value === "demo" ? "Demo spot finder" : "your server"; }, send: ask, maxSize: 256, window: { center: -500, width: 1500 }, batch: 4 },
});

function showResult(result, isOpen = true) {
  if (isOpen) {
    $("result").hidden = false;
    $("show").setAttribute("aria-expanded", "true");
    $("show").textContent = "Hide the result";
  }
  $("json").textContent = JSON.stringify(result, null, 2);
}
work.on("changed", (result) => showResult(result, false));

$("show").addEventListener("click", () => {
  if ($("result").hidden) return showResult(work.result());
  $("result").hidden = true;
  $("show").setAttribute("aria-expanded", "false");
  $("show").textContent = "Show the result";
});
$("download").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([$("json").textContent], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: "labels.json" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});
$("model").addEventListener("change", () => {
  $("url").hidden = $("model").value === "demo";
  work.stop(); // each suggestion is kept with the name of the model it is of
});
let session = null;
$("reset").addEventListener("click", async () => {
  if (!confirm("Delete all labels of this demo?")) return;
  await session?.close({ ask: false });
  localStorage.removeItem(KEPT);
  location.reload();
});

const provider = new FileListProvider(await makeImages());
session = await mount($("viewer"), work.options({ provider, studyUid: STUDY }));
