# Synthetic whole slide image fixtures

Small VL Whole Slide Microscopy Image Storage (`1.2.840.10008.5.1.4.1.1.77.1.6`) instances for the
region / WSI stitching tests in `src/dicom_io/region_tests.rs`, the CLI tests and the binding smoke
tests. No patient data: every pixel is a function of its position in the total pixel matrix, so a
test can check what a correctly stitched image holds at any coordinate. Regenerate (byte-identical)
with pydicom 2.4+, numpy and Pillow:

    python3 test/files/wsi_synth/make_fixtures.py

All files carry Modality SM, a shared FrameOfReferenceUID, `TotalPixelMatrixOriginSequence`,
`SharedFunctionalGroupsSequence` > `PixelMeasuresSequence` (0.5 um/px at the base level,
scaled per level) and `OpticalPathIdentificationSequence`, an `OpticalPathSequence` with one
brightfield path, `DimensionOrganizationType` and a `DimensionOrganizationSequence`.

| File | Organization | Matrix | Tiles | Pixels | Purpose |
|---|---|---|---|---|---|
| `pyramid_l0_jpeg.dcm` | TILED_FULL | 1000x750 | 256x256, 4x3 (last column 232, last row 238 wide) | JPEG Baseline, YBR_FULL_422 | pyramid base level, `ORIGINAL\PRIMARY\VOLUME\NONE` |
| `pyramid_l1_jpeg.dcm` | TILED_FULL | 500x375 | 256x256, 2x2 | JPEG Baseline, YBR_FULL_422 | level 1 (1/2), `DERIVED\PRIMARY\VOLUME\RESAMPLED` |
| `pyramid_l2_native.dcm` | TILED_FULL | 250x188 | 128x128, 2x2 | uncompressed RGB | level 2 (1/4), `DERIVED\PRIMARY\VOLUME\RESAMPLED` |
| `sparse_native.dcm` | TILED_SPARSE | 520x330 | 128x128, 13 frames | uncompressed RGB | per-frame positions, missing tiles, an overlapping tile |
| `full_mono_2planes.dcm` | TILED_FULL | 300x200 | 64x64, 5x4 per plane, 2 focal planes | uncompressed MONOCHROME2 | focal plane selection by frame order |

The three `pyramid_*` files share one SeriesInstanceUID and PyramidUID: one slide at three
resolutions. Their content is a tissue-like H&E image (near-white glass `(238,234,242)`, pink
stroma ellipses with a horizontal gradient, purple "nuclei") with three solid markers in base-level
coordinates (`x0,y0`-`x1,y1`, exclusive):

- blue `(0,0,255)` at `232,40`-`280,88`, across the level 0 tile column boundary at x=256;
- red `(220,0,0)` at `480,480`-`544,544`, across the level 0 tile row boundary at y=512;
- green `(0,200,0)` at `900,680`-`964,740`, inside the partial bottom-right tile.

Levels 1 and 2 are box-filtered downsamples of the base image. JPEG edge tiles are padded by
repeating the last row/column (so the padding can't bleed into real pixels through the JPEG
blocks); the uncompressed edge tiles are padded with magenta `(255,0,255)`, which a correct reader
never shows.

`sparse_native.dcm` is position-coded: pixel `(x, y)` is `R = x mod 256`, `G = y mod 256`,
`B = ((x + 2y) div 16) mod 256`. Its 128px grid has 5x3 positions; tiles `(1,1)`, `(4,0)` and
`(2,2)` (tile column, tile row) are deliberately absent and render as the background color
(white by default). An extra frame at `x=192, y=0` overlaps tiles `(1,0)` and `(2,0)` with the same
content. Frames are stored in a scrambled order; each frame's 1-based
`ColumnPositionInTotalImagePixelMatrix`/`RowPositionInTotalImagePixelMatrix` is in its
`PerFrameFunctionalGroupsSequence` > `PlanePositionSlideSequence` item.

`full_mono_2planes.dcm` stores all 20 tiles of focal plane 0, then all 20 of focal plane 1
(`TotalPixelMatrixFocalPlanes` 2). Plane 0 pixel `(x, y)` is `(x + 3y) mod 251`; plane 1 is
`255` minus that.

The real slide `test/files/wsi.dcm` (CPTAC, 3610x1367, 240px JPEG tiles, TILED_FULL) is used
alongside these.
