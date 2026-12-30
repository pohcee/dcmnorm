// The host of the storage tests (docs/viewer-host-contract.md section 3), in the page of host-page.js: the fake storage over the
// page's private file system and the kit's synthetic study, with its controls as window.__s:
//   .made, .study, .storage, .disk    syntheticStudy(1), its FakeStudy, the storage, the disk
//   .open(options)                    mounts the viewer over it; .session, .opened, .closed (the `closed` event's reason)
//   .level(pane)                      the grey level in the middle of a pane's image, or null while it shows none
//   .rgb(pane)                        the colour there, or null
//   .arrive(sops), .state()           objects whole; what the source says of the study
//   .undecodable(object)              the object with half of its pixel data, which is whole as a file
//   .variant(object, elements)        the object with other header elements (tag -> {vr, Value}), in its file too
//   .report(n, text) .keyObject(n, text, images) .presentation(n, level, images) .pdf(n, text)
//                                     document n of series 11 to 14: a structured report, a key object selection, a presentation
//                                     state whose window shows its images at `level`, an encapsulated PDF
const { test } = require("./fixtures");
const { hostPage } = require("./host-page");

const base = () => process.env.DV_UITEST_BASE;

async function setUp({ root, list }) {
  const { createFakeStorage } = await import(`${root}/src/testing/fake-storage.js`);
  const { opfsDisk } = await import(`${root}/src/testing/disks.js`);
  const synthetic = await import(`${root}/src/testing/synthetic.js`);
  const disk = opfsDisk();
  const storage = createFakeStorage({ disk });
  const made = synthetic.syntheticStudy(1);
  const study = storage.study(made.studyUid);
  const s = (window.__s = { disk, storage, made, study, synthetic, kinds: {} });
  for (const object of made.objects) s.kinds[object.sop] = object;
  s.summary = synthetic.summaryOf(made.studyUid, made.objects);
  if (list) study.list(made.objects, { listing: "complete", summary: s.summary });
  s.open = async (options = {}) => {
    const { mount } = await import(`${root}/src/index.js`);
    s.closed = null;
    s.session = await mount(document.getElementById("viewer"), { storage, studyUid: made.studyUid, ...options });
    s.session.on("closed", (event) => {
      s.closed = event;
    });
    s.opened = await s.session.opened;
    return s.opened;
  };
  s.arrive = async (sops) => {
    for (const sop of [].concat(sops)) await study.arrive(sop);
  };
  s.variant = (object, elements) => {
    const header = Object.fromEntries(Object.entries({ ...object.header, ...elements }).filter(([, element]) => element)); // null: without it
    const pixels = object.bytes.slice(-2 * object.frames * header["00280010"].Value[0] * header["00280011"].Value[0]);
    const bytes = synthetic.part10({ ...header, "7FE00010": { vr: "OW", bytes: pixels } });
    const of = (tag) => header[tag].Value[0];
    return { ...object, header, bytes, size: bytes.length, sopClass: of("00080016"), series: of("0020000E"), sop: of("00080018") };
  };
  s.undecodable = (object) => {
    const bytes = synthetic.part10({ ...object.header, "7FE00010": { vr: "OW", bytes: object.bytes.slice(-1000) } });
    return { ...object, bytes, size: bytes.length };
  };
  const { writePdf } = await import(`${root}/src/core/objects/pdf-writer.js`);
  const one = (vr, value) => ({ vr, Value: [value] });
  const document_ = (series, n, modality, sopClass, elements, file = {}) => {
    const of = synthetic.syntheticImage({ study: made.studyUid, series: synthetic.uid(1, series), sop: synthetic.uid(1, series, n), number: n, seriesNumber: series, levels: [0], rows: 8, cols: 8 });
    const header = { ...Object.fromEntries(Object.entries(of.header).filter(([tag]) => !/^(0028|0018|002000[3456789]|00080008)/.test(tag))), "00080016": one("UI", sopClass), "00080060": one("CS", modality), ...elements };
    const bytes = synthetic.part10({ ...header, ...file });
    return { ...of, header, bytes, size: bytes.length, sopClass, frames: 1 };
  };
  const concept = (meaning) => ({ vr: "SQ", Value: [{ "00080100": one("SH", "SYN1"), "00080102": one("SH", "99SYN"), "00080104": one("LO", meaning) }] });
  const said = (text) => ({ "0040A010": one("CS", "CONTAINS"), "0040A040": one("CS", "TEXT"), "0040A043": concept("Finding"), "0040A160": one("UT", text) });
  const content = (title, items) => ({ "0040A040": one("CS", "CONTAINER"), "0040A043": concept(title), "0040A730": { vr: "SQ", Value: items } });
  const names = (image) => ({ "00081150": one("UI", image.sopClass), "00081155": one("UI", image.sop) });
  s.report = (n, text) => document_(11, n, "SR", "1.2.840.10008.5.1.4.1.1.88.11", content("Synthetic report", [said(text)]));
  s.keyObject = (n, text, images) => document_(12, n, "KO", "1.2.840.10008.5.1.4.1.1.88.59", content("Of Interest", [said(text), ...images.map((image) => ({ "0040A010": one("CS", "CONTAINS"), "0040A040": one("CS", "IMAGE"), "00081199": { vr: "SQ", Value: [names(image)] } }))]));
  s.presentation = (n, level, images) => document_(13, n, "PR", "1.2.840.10008.5.1.4.1.1.11.1", {
    "00700080": one("CS", `STATE${n}`),
    "00081115": { vr: "SQ", Value: [{ "0020000E": one("UI", images[0].series), "00081140": { vr: "SQ", Value: images.map(names) } }] },
    "00283110": { vr: "SQ", Value: [{ "00281050": one("DS", String(images[0].levels[0] * (128 / level))), "00281051": one("DS", String(images[0].levels[0] * (256 / level))) }] },
  });
  s.pdf = (n, text) => document_(14, n, "DOC", "1.2.840.10008.5.1.4.1.1.104.1", { "00420012": one("LO", "application/pdf") }, { "00420011": { vr: "OB", bytes: writePdf({ pages: "a4", title: text, header: [], blocks: [{ p: text }], footer: () => "", creationDate: new Date(0) }) } });
  const { viewerPage } = await import(`${root}/src/testing/page.js`);
  Object.assign(s, viewerPage(document.getElementById("viewer")), { open: s.open });
  s.rgb = (n = 0) => {
    const shown = [...s.pane(n).querySelectorAll(".viewer-gpu-canvas, .viewer-image")].find((el) => getComputedStyle(el).display !== "none" && el.getClientRects().length && (el.naturalWidth || el.width));
    if (!shown) return null;
    const one = document.createElement("canvas");
    one.width = one.height = 1;
    const ctx = one.getContext("2d");
    ctx.drawImage(shown, ((shown.naturalWidth || shown.width) >> 1) - 1, ((shown.naturalHeight || shown.height) >> 1) - 1, 2, 2, 0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
}

/** Opens the host's page with the storage set up. `list`: the study is listed, headers there and no bytes. */
async function storagePage(page, { list = true, ...host } = {}) {
  test.skip(!!process.env.DV_UITEST_SITE, "src/testing is not a part of a built site");
  await hostPage(page, host);
  await page.evaluate(setUp, { root: base(), list });
}

module.exports = { storagePage };
