// dcmnorm-viewer/testing (docs/viewer.md "Testing a host's storage"): a storage to play the host with, synthetic studies, and
// the conformance suite. Depends on the contract and on the viewer's page, not on its modules.
export { CASES, fakeHost, runConformance } from "./conformance.js";
export { memoryDisk, opfsDisk } from "./disks.js";
export { createFakeStorage } from "./fake-storage.js";
export { viewerPage } from "./page.js";
export { seeded } from "./random.js";
export { corrected, summaryOf, syntheticImage, syntheticStudy } from "./synthetic.js";
