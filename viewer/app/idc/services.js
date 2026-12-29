// The two services of the NCI Imaging Data Commons (IDC) that the published page asks. scripts/build-site.mjs reads them from here too, for the
// page's policy: nowhere else are they named.

/** IDC's public DICOMweb proxy, over all of its current release. It counts what an address and all of its users take in a day. */
export const DICOMWEB = "https://proxy.imaging.datacommons.cancer.gov/current/viewer-only-no-downloads-see-tinyurl-dot-com-slash-3j3d9jyp/dicomWeb";
/** IDC's API: the collection, the license and the sizes of a study's series. A beta; a study opens without it too. */
export const API = "https://api.imaging.datacommons.cancer.gov/v3";
/** IDC's own viewers. Only linked to. */
export const PORTAL = "https://viewer.imaging.datacommons.cancer.gov";
