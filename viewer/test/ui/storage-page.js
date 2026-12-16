// The host of the storage tests (docs/viewer-host-contract.md section 3), in the page of host-page.js: the fake storage over the
// page's private file system and the kit's synthetic study, with its controls as window.__s:
//   .made, .study, .storage, .disk    syntheticStudy(1), its FakeStudy, the storage, the disk
//   .open(options)                    mounts the viewer over it; .session, .opened, .closed (the `closed` event's reason)
//   .level(pane)                      the grey level in the middle of a pane's image, or null while it shows none
//   .arrive(sops), .state()           objects whole; what the source says of the study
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
  s.pane = (n = 0) => document.querySelectorAll("#viewer .viewport-pane")[n];
  s.level = (n = 0) => {
    const pane = s.pane(n);
    if (!pane) return null;
    const shown = [...pane.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].find((el) => {
      const style = getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && el.getClientRects().length && (el.width || el.naturalWidth);
    });
    if (!shown || (shown.tagName === "IMG" && !shown.naturalWidth)) return null;
    const copy = document.createElement("canvas");
    copy.width = copy.height = 1;
    const ctx = copy.getContext("2d");
    const w = shown.naturalWidth || shown.width;
    const h = shown.naturalHeight || shown.height;
    ctx.drawImage(shown, (w >> 1) - 1, (h >> 1) - 1, 2, 2, 0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[0];
  };
}

/** Opens the host's page with the storage set up. `list`: the study is listed, headers there and no bytes. */
async function storagePage(page, { list = true, ...host } = {}) {
  await hostPage(page, host);
  await page.evaluate(setUp, { root: base(), list });
}

module.exports = { storagePage };
