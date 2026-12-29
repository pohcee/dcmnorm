# IDC studies in the demo viewer: initial idea (public buckets)

Status: idea, 2026-12-28. Not approved, nothing built. Issue: [#208](https://github.com/pohcee/dcmnorm/issues/208).
The alternative is [the DICOMweb plan](../plans/2026-12-28-idc-studies-dicomweb.md).

## Intent

The published demo shows made-up studies. Let it open any study of the NCI Imaging Data Commons (IDC) by its UID, given in the
page's address. The issue's example is a slide with annotations (ANN) and segmentations (SEG): study
`2.25.160953126205803442782538250559287797847`.

## The idea

The browser reads IDC's public buckets directly. There is no server of ours and no download before the study opens. An adapter
implements `StudyStorage` ([host contract](../../viewer-host-contract.md), section 3) and brings byte ranges on demand (3.5), which
the viewer already uses for slides, so the viewer's core changes little or not at all.

1. **Address:** `?idc=<StudyInstanceUID>`, optionally `&series=<SeriesInstanceUID>`, beside today's `?sample=`.
2. **Adapter** in `viewer/app/idc/`:
   - checks the UID, then looks the study's series up through the IDC API v3 (`/sql`);
   - lists each series' files from S3;
   - reads slides by byte range and other objects whole, a few at a time, in the order of the viewer's demand;
   - keeps what it read in the browser's private storage and cleans it up.
3. **Content security policy:** the API and the three buckets are allowed in the published demo's build only. The same page also
   serves as the viewer on a patient's disc, which must not reach the network.
4. **Page:** a UID box on the start screen; a bar above the viewer with collection, license, citation and a link to IDC; a few
   real studies beside or in place of the made-up samples.
5. **Tests:** the storage conformance suite, and browser tests against a mocked IDC. No live network in CI.

Two pull requests: the adapter with the address, slides and radiology; then SEG by byte range.

## What was checked (2026-12-28)

| Check | Result |
|---|---|
| `idc-open-data` on S3 and GCS | CORS `*`, `Range` allowed, listing works |
| `idc-open-data-two`, `idc-open-data-cr` on S3 | Reachable, CORS `*` |
| 64 KB range of an 897,645,954-byte slide level | 206 in 0.41 s |
| IDC API v3 (3.0.0b9) `/sql` | CORS `*`, about 0.37 s |
| Slide studies in IDC | 24,178; median 1.4 GB, 90th percentile 5.2 GB |
| Other studies | 145,811; median 219 MB and 205 instances, 90th percentile 586 MB |

## Limits

- The viewer reads SEG and ANN whole. In the example the nuclei SEG series is 767 MB and the ANN 170 MB, so they should load only when
  asked for, with their size shown. SEG by byte range is a change to the core.
- Slides by range need Chromium 121 or later. Radiology in Firefox and Safari is untested.
- For radiology no lookup from bucket file to SOP Instance UID was found, so images appear as their headers arrive. For slides
  `sm_instance_index` has it.

## Open decision

Depend on the v3 API while it is a beta (recommended, kept in one module), or publish our own UID index with each IDC release.

## Rejected

Downloading the whole study first: too large for slides (sizes above).
