// The host of the storage tests (docs/viewer-host-contract.md section 3), in the page of host-page.js: the fake storage over the
// page's private file system and the kit's synthetic study, with its controls as window.__s:
//   .made, .study, .storage, .disk    syntheticStudy(1), its FakeStudy, the storage, the disk
//   .open(options)                    mounts the viewer over it; .session, .opened, .closed (the `closed` event's reason)
//   .level(pane)                      the grey level in the middle of a pane's image, or null while it shows none
//   .rgb(pane)                        the colour there, or null
//   .arrive(sops), .state()           objects whole; what the source says of the study
//   .undecodable(object)              the object with half of its pixel data, which is whole as a file
//   .variant(object, elements)        the object with other header elements (tag -> {vr, Value}), in its file too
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
    const header = { ...object.header, ...elements };
    const pixels = object.bytes.slice(-2 * object.frames * header["00280010"].Value[0] * header["00280011"].Value[0]);
    const bytes = synthetic.part10({ ...header, "7FE00010": { vr: "OW", bytes: pixels } });
    const of = (tag) => header[tag].Value[0];
    return { ...object, header, bytes, size: bytes.length, sopClass: of("00080016"), series: of("0020000E"), sop: of("00080018") };
  };
  s.undecodable = (object) => {
    const bytes = synthetic.part10({ ...object.header, "7FE00010": { vr: "OW", bytes: object.bytes.slice(-1000) } });
    return { ...object, bytes, size: bytes.length };
  };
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
  await hostPage(page, host);
  await page.evaluate(setUp, { root: base(), list });
}

module.exports = { storagePage };
