// The cases of test/wsi_layout/expected.json (files are under test/files). No side effects, so
// the other bindings' tests can import it. The layout_* files are written by
// src/dicom_io/wsi_layout_tests.rs (DCMNORM_WRITE_WSI_LAYOUT_FIXTURES=1) from the wsi_synth files:
// LABEL + OVERVIEW extras, a level candidate with no TotalPixelMatrixColumns (skipped, with its
// reason), two optical paths (the second with a description), and a level with no pixel spacing
// or UIDs (those keys are left out). Compare parsed JSON, never text.
export const CASES = [
  { name: "pyramid", files: ["wsi_synth/pyramid_l2_native.dcm", "wsi_synth/pyramid_l0_jpeg.dcm", "wsi_synth/pyramid_l1_jpeg.dcm"] },
  { name: "sparse", files: ["wsi_synth/sparse_native.dcm"] },
  { name: "mono-2-planes", files: ["wsi_synth/full_mono_2planes.dcm"] },
  { name: "wsi", files: ["wsi.dcm"] },
  { name: "wsi-ybr", files: ["wsi_ybr.dcm"] },
  { name: "extras", files: ["wsi_synth/layout_overview_small.dcm", "wsi_synth/pyramid_l0_jpeg.dcm", "wsi_synth/layout_label_small.dcm"] },
  { name: "skipped", files: ["wsi_synth/pyramid_l0_jpeg.dcm", "wsi_synth/layout_skipped_no_matrix_small.dcm"] },
  { name: "two-paths", files: ["wsi_synth/layout_two_paths_small.dcm"] },
  { name: "bare-level", files: ["wsi_synth/layout_bare_level_small.dcm"] },
];
