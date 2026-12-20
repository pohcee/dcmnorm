// dcmnorm-viewer/testing (docs/viewer.md "Testing a host's storage"): a storage to play the host with, synthetic studies, and
// the conformance suite. Depends on the contract and on what the viewer's page shows, not on its modules; but which prepared
// assets the viewer gave up waiting for it alone knows (prepared-cases.js passedOver).
export { CASES, conformanceReport, fakeHost, runConformance } from "./conformance.js";
export { memoryDisk, opfsDisk } from "./disks.js";
export { createFakeStorage } from "./fake-storage.js";
export { viewerPage } from "./page.js";
export { seeded } from "./random.js";
export { corrected, part10, summaryOf, syntheticImage, syntheticStudy, uid, withLevels } from "./synthetic.js";
