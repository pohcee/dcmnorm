# IDC Studies in the Demo Viewer over DICOMweb: Implementation Plan

Status: 2026-12-28. Radiology is implemented on `feat/idc-dicomweb-demo`; slides are left for later. Issue: [#208](https://github.com/pohcee/dcmnorm/issues/208).
An alternative that reads IDC's buckets is in [the initial idea](../specs/2026-12-28-idc-studies-in-demo-initial-idea.md).

**Goal:** `https://pohcee.com/dcmnorm/viewer/?idc=<StudyInstanceUID>` opens that radiology study of the NCI Imaging Data Commons (IDC).

**Architecture:** A folder of the demo page, `viewer/app/idc/`, implements the host contract's `StudyStorage` over IDC's public DICOMweb proxy: searches for the
list, metadata for the headers, whole objects for the images. IDC's API v3 (a beta) adds what DICOMweb doesn't say: collection, license, DOI and
sizes. The viewer's core and the contract (1.4) don't change.

**Tech stack:** browser JavaScript modules, `node --test`, Playwright. No new dependency.

## Scope

| In | Left for later |
|---|---|
| CT, MR, PET, radiographs, mammograms and other radiology images | Slide microscopy and its annotations (see the end) |
| Their segmentations, contours and reports | IDC's S3 buckets, as an optimization or a fallback |
| A link, a box on the start screen, a series to begin with | Searching IDC from the page; a list of example studies |

## What the services give, measured

Measured on 2026-12-28 from one location. Each timing is a single run.

| Question | Result |
|---|---|
| Access | No login. CORS allows any origin asked from |
| Listing | `/instances` gives 1,000 rows by default and **says nothing about the rest**; `limit` and `offset` work |
| Headers | `/series/{uid}/metadata`: 0.9 MB in 3.4 s for a 206-instance CT study |
| Whole object | `Accept: application/dicom; transfer-syntax=*` gives the stored transfer syntax. The one file compared was byte-identical to the bucket's |
| `Range` | Ignored: the whole body comes with 200 |
| CT images | 24 images (12.6 MB), 6 at a time: 8.9 s, about 1.4 MB/s |
| Study not in IDC | `/series` and `/instances`: 204 with no body; `/metadata`: 502 |
| API v3 | `POST /v3/sql` with the study's UID as a parameter gives one row a series |

## Constraint: the proxy's policy

[IDC's policy](https://learn.canceridc.dev/portal/proxy-policy) caps traffic per IP address and, per day, over all users. When the daily cap is reached,
every user of IDC's viewers is cut off until the next UTC day. The amounts aren't published there. For whole images IDC recommends the buckets, and it may
restrict the proxy to its own viewers in future. Hence:

- Images are fetched only when the viewer asks for them, and dropped from the queue when it no longer does. The viewer asks for every series of the
  open study in turn, so a study that stays open is loaded completely.
- Large objects wait for the reader (limits below).
- A refusal (403, 429) stops every request until the reader presses "Try again".

## Rules

- IDC can be reached only from a page built with `--idc`. The page in git, the npm package and a patient disc's viewer keep their policy of `'self'`.
- Nothing is sent to IDC but the UIDs that are asked for, and only after an IDC study is opened.
- At most 6 requests at a time, 4 of them for headers while an image is waited for.
- A listing that may be cut short is never shown as complete.
- Tests never ask the live services.

| Held back until the reader presses Load | Limit |
|---|---|
| A derived object (segmentation, contours, report) | 50 MB |
| All derived objects of a study together | 100 MB |
| An image | 300 MB |

A series named in the address isn't held back. If everything in a study is, it is loaded after all, as there is nothing else to show. Sizes are the average
of the series, from the API; if the API doesn't answer within 3 s, they are guessed from rows, columns, frames and bits.

## Design

### Address and page

- `?idc=<StudyInstanceUID>[&series=<SeriesInstanceUID>]`. UIDs are checked before any request.
- The start screen has a box that takes a study's UID or a link to it in IDC's viewer.
- A bar above the viewer names the collection, license and DOI, links to IDC, and says what is held back, what was left out and what went wrong. English and
  Spanish.

### Contract and services

| Contract | Request |
|---|---|
| `open` | The study's row, its series, the first 1,000 instances, and the API's rows. Nothing found: `DV_STUDY_NOT_FOUND` |
| `snapshot`, `changes` | Further pages until a short one; `listing: "partial"` until then |
| `headers` | `/series/{uid}/metadata`, once a series, the one that is waited for first |
| `demand` | `/instances/{sop}`, whole |
| `related` | None |

Errors: 404 is final for the object; 5xx and a lost connection are tried twice more, then the object has failed; 403 and 429 fail all that is waited for, with
a message on IDC's limits. Any failed object can be tried again by the reader.

### Files

| File | Responsibility |
|---|---|
| `viewer/app/idc/services.js` | The services' addresses, the only place that has them |
| `viewer/app/idc/address.js` | `?idc=`, pasted links, UID checks |
| `viewer/app/idc/requests.js`, `api.js` | Requests, retries, kinds of error |
| `viewer/app/idc/storage.js` | `StudyStorage`: list, queue, limits, refusals |
| `viewer/app/idc/index.js`, `words.js` | Start-screen box, bar, texts |
| `viewer/app/page.js`, `index.html`, `css/page.css` | Opens `?idc=`; an empty `<meta name="dv-idc">` |
| `viewer/scripts/build-site.mjs` | `--idc` fills the meta tag and adds the two services to `connect-src` |
| `.github/workflows/release.yml` | The published demo is built with `--idc` |

## Tests

| File | Covers |
|---|---|
| `viewer/test/idc-dicomweb.test.js` | Addresses, answers, retries, refusals, abort |
| `viewer/test/idc-storage.test.js` | Lists over 1,000, order of requests, limits, failures, "Try again", closing |
| `viewer/test/site-build.test.js` | Without `--idc` the policy is unchanged; with it only the two services are added |
| `viewer/test/ui/idc.spec.js` | The page in Chromium, with an archive in memory (`viewer/test/idc-archive.mjs`) in the services' place |

## Delivery

1. The branch goes to the fork `fedorov/dcmnorm`, and an `--idc` build of it to the fork's GitHub Pages.
2. The deployed page is checked with studies of the live service: CT with a segmentation, MR, DX, mammogram, PET/CT, contours, a study of slides only, and
   an unknown UID.
3. A pull request to `pohcee/dcmnorm` follows only after that.

## Open points

- Ask support@canceridc.dev, before release, whether a public demo may use the proxy, what the caps are, and what is answered at the cap. The code
  expects 403 or 429.
- The proxy's address says "viewer only, no downloads", while the viewer has buttons that save what is open. Decide whether they stay for IDC studies.

## Risks

| Risk | Answer |
|---|---|
| IDC closes the proxy to other sites | The adapter is one folder. The buckets stay possible |
| The demo uses up a shared quota | Loading on demand, the limits, no retries after a refusal, asking IDC first |
| Radiology is slow (about 1.4 MB/s seen) | The shown series loads first |
| The API is a beta | A study opens without it, without collection, license and DOI |
| "current" in the proxy's address moves with IDC's releases | A study withdrawn from IDC is "not found" |

## Later: slides

The median slide study is 1.4 GB, so slides can't be fetched whole. The proxy ignores `Range` but serves tiles by number, byte for byte as stored: 48
tiles took 5.0 s one per request and 1.2 s in eights. In a trial, a slide's header rebuilt from the metadata gave the same pixel facts as the file's, and three
tiles decoded to the same pixels.

Two ways to use that, neither built:

- The contract gets reads of *frames by number* beside its byte ranges (1.2).
- The adapter lays out a file of its own with a fixed slot for each tile and an Extended Offset Table, and answers byte ranges from it. That might need no
  change to the contract; it hasn't been tried.
