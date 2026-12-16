//! HEVC slice segment header parsing (spec 7.3.6.1, semantics 7.4.7.1).
//!
//! A dependent slice segment (`dependent_slice_segment_flag = 1`) has a
//! minimal header (just the slice address + byte alignment) and inherits
//! every other field from the most recent independent slice segment in the
//! picture. The parser returns a `SliceHeader` with the inherited fields
//! left at their defaults; the caller (`Decoder`) fills them in from the
//! saved independent slice header.

use crate::hevc::decode::bitstream::BitstreamReader;
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::nal::NalUnitType;
use crate::hevc::decode::pps::Pps;
use crate::hevc::decode::sps::{parse_st_ref_pic_set, ShortTermRps, Sps};

/// HEVC slice type (spec table 7-7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SliceType {
    B = 0,
    P = 1,
    I = 2,
}

/// Per-slice long-term reference picture set (parsed from the slice header
/// when `long_term_ref_pics_present_flag = 1`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LongTermRefPicSet {
    /// POC LSB for each long-term reference (either inherited from the SPS
    /// LT table via `lt_idx_sps` or signaled inline as `poc_lsb_lt[i]`).
    pub poc_lsb_lt: Vec<u32>,
    /// `used_by_curr_pic_lt_flag[i]`.
    pub used_by_curr_pic_lt_flag: Vec<bool>,
    /// Optional POC MSB delta, per spec 7.4.7.1 "long-term refs".
    pub delta_poc_msb_present_flag: Vec<bool>,
    pub delta_poc_msb_cycle_lt: Vec<u32>,
    /// `num_long_term_sps`: the first this many entries come from the
    /// SPS candidates, the rest are coded in the slice header (the MSB
    /// cycle accumulation restarts at the first of those, eq. 7-52).
    pub num_long_term_sps: usize,
}

/// Parsed `ref_pic_list_modification()` syntax (spec 7.3.6.2).
///
/// When `ref_pic_list_modification_flag_l{0,1}` is false, the corresponding
/// `list_entry_l{0,1}` is empty and the temp list is used unchanged. When
/// the flag is true, the list has exactly `num_ref_idx_l{0,1}_active_minus1
/// + 1` entries, each an index into the temp list.
#[derive(Debug, Clone, Default)]
pub struct RefPicListModification {
    pub ref_pic_list_modification_flag_l0: bool,
    pub list_entry_l0: Vec<u32>,
    pub ref_pic_list_modification_flag_l1: bool,
    pub list_entry_l1: Vec<u32>,
}

/// Maximum number of reference pictures per list for weight table storage.
const MAX_REFS: usize = 16;

/// `pred_weight_table( )` (7.3.6.3, 7.4.7.3), by list and reference index:
/// LumaWeightL0, luma_offset_l0, ChromaWeightL0 and ChromaOffsetL0, and the same
/// for L1. Chroma is [Cb, Cr]. Offsets are in the units in which they are coded.
#[derive(Debug, Clone)]
pub struct PredWeightTable {
    pub luma_log2_weight_denom: u8,
    pub chroma_log2_weight_denom: u8,
    pub luma_weight_l0: [i16; MAX_REFS],
    pub luma_offset_l0: [i16; MAX_REFS],
    pub chroma_weight_l0: [[i16; 2]; MAX_REFS],
    pub chroma_offset_l0: [[i16; 2]; MAX_REFS],
    pub luma_weight_l1: [i16; MAX_REFS],
    pub luma_offset_l1: [i16; MAX_REFS],
    pub chroma_weight_l1: [[i16; 2]; MAX_REFS],
    pub chroma_offset_l1: [[i16; 2]; MAX_REFS],
    /// high_precision_offsets_enabled_flag: offsets are at the sample bit
    /// depth and are not scaled by `1 << (BitDepth - 8)` (spec 7.4.7.3).
    pub high_precision_offsets: bool,
}

impl Default for PredWeightTable {
    fn default() -> Self {
        Self {
            luma_log2_weight_denom: 0,
            chroma_log2_weight_denom: 0,
            luma_weight_l0: [0; MAX_REFS],
            luma_offset_l0: [0; MAX_REFS],
            chroma_weight_l0: [[0; 2]; MAX_REFS],
            chroma_offset_l0: [[0; 2]; MAX_REFS],
            luma_weight_l1: [0; MAX_REFS],
            luma_offset_l1: [0; MAX_REFS],
            chroma_weight_l1: [[0; 2]; MAX_REFS],
            chroma_offset_l1: [[0; 2]; MAX_REFS],
            high_precision_offsets: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SliceHeader {
    pub first_slice_segment_in_pic_flag: bool,
    pub no_output_of_prior_pics_flag: bool,
    pub slice_pic_parameter_set_id: u32,
    pub dependent_slice_segment_flag: bool,
    pub slice_segment_address: u32,
    pub slice_type: SliceType,
    pub pic_output_flag: bool,
    /// Picture order count LSB. 0 for IDR pictures (not coded in the stream).
    pub slice_pic_order_cnt_lsb: u32,
    pub slice_sao_luma_flag: bool,
    pub slice_sao_chroma_flag: bool,
    pub slice_qp_delta: i32,
    /// Effective slice QP: `pps.init_qp + slice_qp_delta`. Spec eq. 7-54.
    pub slice_qp_y: i32,
    /// Slice-level Cb QP offset (spec 7.4.7.1). Summed with
    /// `pps.pps_cb_qp_offset` when deriving chroma QP.
    pub slice_cb_qp_offset: i32,
    /// Slice-level Cr QP offset.
    pub slice_cr_qp_offset: i32,
    /// Per-slice flag enabling per-CU chroma QP offset signaling (spec 7.3.6.1).
    /// Only present if `pps.chroma_qp_offset_list_enabled_flag = 1`.
    pub cu_chroma_qp_offset_enabled_flag: bool,
    /// Slice-level deblocking disable flag. Inherits from PPS unless an
    /// override is signaled.
    pub slice_deblocking_filter_disabled_flag: bool,
    /// Slice-level β offset (per spec, in `2 *` units when applied).
    pub slice_beta_offset_div2: i32,
    /// Slice-level tc offset (per spec, in `2 *` units when applied).
    pub slice_tc_offset_div2: i32,
    /// Byte offsets (relative to the start of
    /// the slice data, i.e. the first byte after the slice header's byte
    /// alignment) where each WPP substream / tile substream starts. The
    /// i-th entry is the byte offset of substream `i + 1`; substream 0
    /// always starts at offset 0.
    ///
    /// One for each of `num_entry_point_offsets`. Empty without tiles and WPP.
    pub entry_point_offsets: Vec<u32>,
    /// Number of bits consumed by the slice header so we know where the
    /// slice data (CABAC bytestream) begins.
    pub header_size_bits: usize,

    // --- Reference pictures and inter prediction ---
    /// `short_term_ref_pic_set_sps_flag`. When true, the slice's ST RPS is
    /// `sps.st_ref_pic_sets[short_term_ref_pic_set_idx]`. When false, the
    /// slice defined its own inline RPS in `short_term_rps`.
    pub short_term_ref_pic_set_sps_flag: bool,
    /// Index into `sps.st_ref_pic_sets` when
    /// `short_term_ref_pic_set_sps_flag == true`; otherwise unused.
    pub short_term_ref_pic_set_idx: u32,
    /// Inline ST RPS parsed from the slice header when
    /// `short_term_ref_pic_set_sps_flag == false`. `None` for IDR slices
    /// (no RPS is coded) or when the flag was set.
    pub short_term_rps: Option<ShortTermRps>,
    /// Parsed long-term RPS for the slice. Empty for IDR slices or SPS
    /// without `long_term_ref_pics_present_flag`.
    pub long_term_rps: LongTermRefPicSet,
    /// `slice_temporal_mvp_enabled_flag`. Only parsed when
    /// `sps.sps_temporal_mvp_enabled_flag = 1`. Defaults to false.
    pub slice_temporal_mvp_enabled_flag: bool,
    /// `num_ref_idx_l0_active_minus1` after override (or the PPS default).
    /// Always >= 0 for P/B slices, 0 otherwise.
    pub num_ref_idx_l0_active_minus1: u32,
    /// `num_ref_idx_l1_active_minus1` after override (or the PPS default).
    /// Only meaningful for B slices.
    pub num_ref_idx_l1_active_minus1: u32,
    /// `mvd_l1_zero_flag`: MvdL1 of bi-predicted blocks is 0 and not coded.
    pub mvd_l1_zero_flag: bool,
    /// CABAC init flag (when `pps.cabac_init_present_flag && P/B slice`).
    pub cabac_init_flag: bool,
    /// For temporal MVP: which reference list holds the collocated picture
    /// (0 = L0, 1 = L1). In P slices it's always 0.
    pub collocated_from_l0_flag: bool,
    /// For temporal MVP: the collocated reference index inside the chosen list.
    pub collocated_ref_idx: u32,
    /// `MaxNumMergeCand = 5 - five_minus_max_num_merge_cand`. Defaults to 5
    /// for I slices (where it's not signaled) to avoid any "unset" sentinel.
    pub max_num_merge_cand: u32,
    /// Parsed `ref_pic_list_modification()` syntax (spec 7.3.6.2). Defaults
    /// to all-disabled when not coded (I slices, `NumPocTotalCurr <= 1`, or
    /// `lists_modification_present_flag = 0`), matching the spec's inferred
    /// values.
    pub ref_pic_list_modification: RefPicListModification,
    /// Weighted prediction table — populated when `weighted_pred_flag` (P) or
    /// `weighted_bipred_flag` (B) is set in the PPS. Otherwise all weights are
    /// `1 << denom` and all offsets are 0.
    pub pred_weight_table: PredWeightTable,
    /// NAL unit type copy — needed for POC derivation downstream.
    pub nal_unit_type: NalUnitType,
    /// `slice_loop_filter_across_slices_enabled_flag`. When false, deblocking
    /// and SAO are suppressed at slice boundaries. Inferred equal to
    /// `pps.pps_loop_filter_across_slices_enabled_flag` when not present.
    pub slice_loop_filter_across_slices_enabled_flag: bool,
    /// NAL temporal id — used by the DPB's "prev_tid0" tracking. Always 0
    /// for fixtures we have today; populated by `Decoder::decode_slice` on
    /// behalf of the slice since the parser doesn't see the NAL header.
    pub temporal_id: u8,
    /// The picture's POC. For IDR slices this is 0; for
    /// non-IDR slices it's filled in by `Decoder::decode_slice` via
    /// `compute_poc`. The parser leaves it at 0.
    pub poc: i32,
}

impl SliceHeader {
    /// Whether the pictures that still wait for output are discarded, if this
    /// one starts a coded video sequence behind another (C.5.2.2). A CRA does
    /// that only after an EOS, and then NoOutputOfPriorPicsFlag is 1 whatever
    /// the slice header says.
    pub fn discards_prior_pictures(&self) -> bool {
        self.nal_unit_type.is_cra() || self.no_output_of_prior_pics_flag
    }
}

/// Parse the slice segment header for a single VCL NAL unit.
///
/// `nal_unit_type` is needed because IDR slices skip POC and RPS parsing.
/// `sps` and `pps` provide the gating fields (SAO, deblock, tiles, ...).
pub fn parse_slice_segment_header(
    rbsp: &[u8],
    nal_unit_type: NalUnitType,
    sps: &Sps,
    pps: &Pps,
) -> Result<SliceHeader, DecodeError> {
    let mut r = BitstreamReader::new(rbsp);

    let first_slice_segment_in_pic_flag = r.read_bit()? == 1;

    let mut no_output_of_prior_pics_flag = false;
    if nal_unit_type.is_irap() {
        no_output_of_prior_pics_flag = r.read_bit()? == 1;
    }

    let slice_pic_parameter_set_id = r.read_ue()?;
    if slice_pic_parameter_set_id != pps.pps_pic_parameter_set_id {
        return Err(DecodeError::InvalidSyntax(
            "slice_pic_parameter_set_id does not match active PPS",
        ));
    }

    // spec 7.3.6.1: dependent_slice_segment_flag and slice_segment_address
    // are only present when first_slice_segment_in_pic_flag == 0. A
    // dependent slice segment carries a minimal header: only the slice
    // address + byte alignment. Every other field is inherited from the
    // most recent independent slice segment in the picture by the caller.
    let mut dependent_slice_segment_flag = false;
    let mut slice_segment_address = 0u32;
    if !first_slice_segment_in_pic_flag {
        if pps.dependent_slice_segments_enabled_flag {
            dependent_slice_segment_flag = r.read_bit()? == 1;
        }
        let pic_size_in_ctbs_y = sps.pic_width_in_ctbs_y() * sps.pic_height_in_ctbs_y();
        slice_segment_address = read_index(
            &mut r,
            pic_size_in_ctbs_y,
            "slice_segment_address out of range",
        )?;
    }

    // Dependent slice segment: skip the big `if (!dependent_slice_segment_flag)`
    // body entirely — every field in it is inherited from the most recent
    // independent slice segment and filled in by the caller. Spec 7.3.6.1
    // explicitly gates the reserved-bits / slice_type / ... region on
    // `!dependent_slice_segment_flag`, but the entry_point_offsets section
    // below and the slice_header_extension + byte_alignment() tail are
    // parsed regardless.
    if !dependent_slice_segment_flag {
        // Reserved slice header bits (none for our PPS).
        for _ in 0..pps.num_extra_slice_header_bits {
            let _ = r.read_bit()?;
        }
    }

    // Inherited-from-independent-segment fields. For a dependent slice
    // segment they stay at their default values here and are filled in by
    // the caller from the saved independent slice header. For an
    // independent slice segment they are decoded from the bitstream.
    let mut slice_type = SliceType::I;
    let mut pic_output_flag = true;
    let mut slice_pic_order_cnt_lsb = 0u32;
    let mut slice_sao_luma_flag = false;
    let mut slice_sao_chroma_flag = false;
    let mut slice_qp_delta = 0i32;
    let mut slice_qp_y = 0i32;
    let mut slice_cb_qp_offset = 0i32;
    let mut slice_cr_qp_offset = 0i32;
    let mut cu_chroma_qp_offset_enabled_flag = false;
    let mut slice_deblocking_filter_disabled_flag = pps.pps_deblocking_filter_disabled_flag;
    // Inferred from the PPS unless the slice overrides them (spec 7.4.7.1).
    let mut slice_beta_offset_div2 = pps.pps_beta_offset_div2;
    let mut slice_tc_offset_div2 = pps.pps_tc_offset_div2;
    let mut slice_loop_filter_across_slices_enabled_flag =
        pps.pps_loop_filter_across_slices_enabled_flag;

    // Reference pictures and inter prediction. Defaults match what an I-slice
    // picture expects: no RPS entries, no temporal MVP, zero ref indices.
    let mut short_term_ref_pic_set_sps_flag = false;
    let mut short_term_ref_pic_set_idx: u32 = 0;
    let mut short_term_rps: Option<ShortTermRps> = None;
    let mut long_term_rps = LongTermRefPicSet::default();
    let mut slice_temporal_mvp_enabled_flag = false;
    let mut num_ref_idx_l0_active_minus1: u32 = pps.num_ref_idx_l0_default_active_minus1;
    let mut num_ref_idx_l1_active_minus1: u32 = pps.num_ref_idx_l1_default_active_minus1;
    let mut mvd_l1_zero_flag = false;
    let mut cabac_init_flag = false;
    let mut collocated_from_l0_flag = true;
    let mut collocated_ref_idx: u32 = 0;
    let mut max_num_merge_cand: u32 = 5;
    let mut pred_weight_table = PredWeightTable::default();
    let mut ref_pic_list_modification = RefPicListModification::default();

    if !dependent_slice_segment_flag {
        let slice_type_raw = r.read_ue()?;
        slice_type = match slice_type_raw {
            0 => SliceType::B,
            1 => SliceType::P,
            2 => SliceType::I,
            _ => {
                return Err(DecodeError::InvalidSyntax("invalid slice_type"));
            }
        };
        // 7.4.7.1: the slices of an IRAP picture are I slices.
        if nal_unit_type.is_irap() && slice_type != SliceType::I {
            return Err(DecodeError::InvalidSyntax("inter slice in an IRAP picture"));
        }

        if pps.output_flag_present_flag {
            pic_output_flag = r.read_bit()? == 1;
        }

        // separate_colour_plane_flag is gated by chroma_format_idc==3, which we
        // already rejected in SPS parsing.

        // POC LSB and RPS, which IDR pictures don't have (their POC is 0).
        if !nal_unit_type.is_idr() {
            slice_pic_order_cnt_lsb = r.read_bits(sps.log2_max_pic_order_cnt_lsb)?;

            short_term_ref_pic_set_sps_flag = r.read_bit()? == 1;
            if !short_term_ref_pic_set_sps_flag {
                // Inline ST RPS. Index passed is num_short_term_ref_pic_sets
                // per spec, so the slice RPS can use any of the SPS RPSs as
                // a reference via delta_idx.
                let rps = parse_st_ref_pic_set(
                    &mut r,
                    sps.num_short_term_ref_pic_sets as usize,
                    sps.num_short_term_ref_pic_sets as usize,
                    &sps.st_ref_pic_sets,
                )?;
                short_term_rps = Some(rps);
            } else {
                if sps.num_short_term_ref_pic_sets == 0 {
                    return Err(DecodeError::InvalidSyntax(
                        "short_term_ref_pic_set_sps_flag set but SPS has no ST-RPSs",
                    ));
                }
                short_term_ref_pic_set_idx = read_index(
                    &mut r,
                    sps.num_short_term_ref_pic_sets,
                    "short_term_ref_pic_set_idx out of range",
                )?;
            }

            if sps.long_term_ref_pics_present_flag {
                long_term_rps = parse_lt_ref_pic_set(&mut r, sps)?;
            }
            // 7.4.7.1: the short-term and long-term pictures together fit
            // in the DPB (every one may be generated if missing, 8.3.3).
            let st_pics = match &short_term_rps {
                Some(rps) => rps.num_delta_pocs(),
                None => sps
                    .st_ref_pic_sets
                    .get(short_term_ref_pic_set_idx as usize)
                    .map_or(0, ShortTermRps::num_delta_pocs),
            };
            if st_pics + long_term_rps.poc_lsb_lt.len()
                > sps.sps_max_dec_pic_buffering_minus1 as usize
            {
                return Err(DecodeError::InvalidSyntax(
                    "reference picture set larger than the DPB",
                ));
            }

            if sps.sps_temporal_mvp_enabled_flag {
                slice_temporal_mvp_enabled_flag = r.read_bit()? == 1;
            }
        }

        if sps.sample_adaptive_offset_enabled_flag {
            slice_sao_luma_flag = r.read_bit()? == 1;
            // Only there with chroma, which every supported format has.
            slice_sao_chroma_flag = r.read_bit()? == 1;
        }

        // What only P and B slices have.
        if slice_type != SliceType::I {
            let num_ref_idx_active_override_flag = r.read_bit()? == 1;
            if num_ref_idx_active_override_flag {
                num_ref_idx_l0_active_minus1 = r.read_ue()?;
                if slice_type == SliceType::B {
                    num_ref_idx_l1_active_minus1 = r.read_ue()?;
                }
            }
            if num_ref_idx_l0_active_minus1 >= 15 || num_ref_idx_l1_active_minus1 >= 15 {
                return Err(DecodeError::InvalidSyntax(
                    "num_ref_idx_l{0,1}_active_minus1 out of range",
                ));
            }

            // `ref_pic_list_modification()` (spec 7.3.6.2) is only there
            // if `lists_modification_present_flag` is set and
            // `NumPocTotalCurr > 1`.
            //
            // `NumPocTotalCurr` is the total number of "current" refs in
            // the resolved RPS = st_curr_before + st_curr_after + lt_curr.
            // We compute it here from the already-resolved ST RPS (either
            // SPS-indexed or inline) plus the slice's LT RPS.
            if pps.lists_modification_present_flag {
                let st_rps: Option<&ShortTermRps> = if short_term_ref_pic_set_sps_flag {
                    sps.st_ref_pic_sets.get(short_term_ref_pic_set_idx as usize)
                } else {
                    short_term_rps.as_ref()
                };
                let mut num_poc_total_curr: u32 = 0;
                if let Some(st) = st_rps {
                    for f in &st.used_by_curr_pic_s0_flag {
                        if *f {
                            num_poc_total_curr += 1;
                        }
                    }
                    for f in &st.used_by_curr_pic_s1_flag {
                        if *f {
                            num_poc_total_curr += 1;
                        }
                    }
                }
                for f in &long_term_rps.used_by_curr_pic_lt_flag {
                    if *f {
                        num_poc_total_curr += 1;
                    }
                }

                if num_poc_total_curr > 1 {
                    ref_pic_list_modification = parse_ref_pic_list_modification(
                        &mut r,
                        slice_type,
                        num_poc_total_curr,
                        num_ref_idx_l0_active_minus1,
                        num_ref_idx_l1_active_minus1,
                    )?;
                }
            }

            if slice_type == SliceType::B {
                mvd_l1_zero_flag = r.read_bit()? == 1;
            }
            if pps.cabac_init_present_flag {
                cabac_init_flag = r.read_bit()? == 1;
            }
            if slice_temporal_mvp_enabled_flag {
                if slice_type == SliceType::B {
                    collocated_from_l0_flag = r.read_bit()? == 1;
                } else {
                    // P slice: always L0.
                    collocated_from_l0_flag = true;
                }
                // collocated_ref_idx is only there if the selected list has
                // more than one entry (spec 7.3.6.1).
                let active_list_max = if collocated_from_l0_flag {
                    num_ref_idx_l0_active_minus1
                } else {
                    num_ref_idx_l1_active_minus1
                };
                if active_list_max > 0 {
                    collocated_ref_idx = r.read_ue()?;
                    if collocated_ref_idx > active_list_max {
                        return Err(DecodeError::InvalidSyntax(
                            "collocated_ref_idx out of range",
                        ));
                    }
                }
            }

            if (pps.weighted_pred_flag && slice_type == SliceType::P)
                || (pps.weighted_bipred_flag && slice_type == SliceType::B)
            {
                pred_weight_table = parse_pred_weight_table(
                    &mut r,
                    slice_type,
                    num_ref_idx_l0_active_minus1 + 1,
                    num_ref_idx_l1_active_minus1 + 1,
                    sps.chroma_format_idc,
                    sps,
                )?;
            }

            let five_minus_max_num_merge_cand = r.read_ue()?;
            if five_minus_max_num_merge_cand > 4 {
                return Err(DecodeError::InvalidSyntax(
                    "five_minus_max_num_merge_cand out of range",
                ));
            }
            max_num_merge_cand = 5 - five_minus_max_num_merge_cand;
        }

        slice_qp_delta = r.read_se()?;
        // 7.4.7.1: SliceQpY is in -QpBdOffsetY..=51.
        let qp_bd_offset_y = 6 * (sps.bit_depth_luma as i32 - 8);
        slice_qp_y = pps
            .init_qp
            .checked_add(slice_qp_delta)
            .filter(|qp| (-qp_bd_offset_y..=51).contains(qp))
            .ok_or(DecodeError::InvalidSyntax("SliceQpY out of range"))?;

        if pps.pps_slice_chroma_qp_offsets_present_flag {
            slice_cb_qp_offset = r.read_se()?;
            slice_cr_qp_offset = r.read_se()?;
            // Each, and each added to the PPS offset, in -12..=12.
            let in_range =
                |o: i32, p: i32| (-12..=12).contains(&o) && (-12..=12).contains(&(o + p));
            if !in_range(slice_cb_qp_offset, pps.pps_cb_qp_offset)
                || !in_range(slice_cr_qp_offset, pps.pps_cr_qp_offset)
            {
                return Err(DecodeError::InvalidSyntax(
                    "slice_cb/cr_qp_offset out of range",
                ));
            }
        }

        if pps.chroma_qp_offset_list_enabled_flag {
            cu_chroma_qp_offset_enabled_flag = r.read_bit()? == 1;
        }

        if pps.deblocking_filter_override_enabled_flag {
            let deblocking_filter_override_flag = r.read_bit()? == 1;
            if deblocking_filter_override_flag {
                slice_deblocking_filter_disabled_flag = r.read_bit()? == 1;
                if !slice_deblocking_filter_disabled_flag {
                    slice_beta_offset_div2 = r.read_se()?;
                    slice_tc_offset_div2 = r.read_se()?;
                    if !(-6..=6).contains(&slice_beta_offset_div2)
                        || !(-6..=6).contains(&slice_tc_offset_div2)
                    {
                        return Err(DecodeError::InvalidSyntax(
                            "slice_beta/tc_offset_div2 out of range",
                        ));
                    }
                }
            }
        }

        if pps.pps_loop_filter_across_slices_enabled_flag
            && (slice_sao_luma_flag
                || slice_sao_chroma_flag
                || !slice_deblocking_filter_disabled_flag)
        {
            slice_loop_filter_across_slices_enabled_flag = r.read_bit()? == 1;
        }
    }

    // Entry points, with tiles or WPP.
    let mut entry_point_offsets: Vec<u32> = Vec::new();
    if pps.tiles_enabled_flag || pps.entropy_coding_sync_enabled_flag {
        let num_entry_point_offsets = r.read_ue()?;
        // 7.4.7.1: one substream per CTB row (WPP), per tile, or per CTB
        // row of each tile column (both).
        let h_ctbs = sps.pic_height_in_ctbs_y() as usize;
        let (cols, rows) = (pps.num_tile_columns, pps.num_tile_rows);
        let max_substreams = match (pps.tiles_enabled_flag, pps.entropy_coding_sync_enabled_flag) {
            (true, true) => cols * h_ctbs,
            (true, false) => cols * rows,
            _ => h_ctbs,
        };
        if num_entry_point_offsets as usize >= max_substreams.max(1) {
            return Err(DecodeError::InvalidSyntax(
                "num_entry_point_offsets too large",
            ));
        }
        if num_entry_point_offsets > 0 {
            entry_point_offsets = parse_entry_points(&mut r, num_entry_point_offsets)?;
        }
    }

    if pps.slice_segment_header_extension_present_flag {
        // Reserved for future extensions (spec 7.3.6.1 / 7.4.7.1): a length in
        // 0..=256 followed by that many bytes, which decoders shall ignore.
        let slice_segment_header_extension_length = r.read_ue()?;
        if slice_segment_header_extension_length > 256 {
            return Err(DecodeError::InvalidSyntax(
                "slice_segment_header_extension_length out of range",
            ));
        }
        for _ in 0..slice_segment_header_extension_length {
            r.read_bits(8)?;
        }
    }

    // byte_alignment(): one '1' bit followed by zero bits up to a byte boundary.
    // Spec 7.3.2.12.
    let one_bit = r.read_bit()?;
    if one_bit != 1 {
        return Err(DecodeError::InvalidSyntax("byte_alignment: expected 1 bit"));
    }
    while !at_byte_boundary(&r) {
        let zero_bit = r.read_bit()?;
        if zero_bit != 0 {
            return Err(DecodeError::InvalidSyntax("byte_alignment: expected 0 bit"));
        }
    }

    let (byte_offset, bit_offset) = r.position();
    debug_assert_eq!(bit_offset, 0, "byte_alignment should be byte-aligned");
    let header_size_bits = byte_offset * 8;

    Ok(SliceHeader {
        first_slice_segment_in_pic_flag,
        no_output_of_prior_pics_flag,
        slice_pic_parameter_set_id,
        dependent_slice_segment_flag,
        slice_segment_address,
        slice_type,
        pic_output_flag,
        slice_pic_order_cnt_lsb,
        slice_sao_luma_flag,
        slice_sao_chroma_flag,
        slice_qp_delta,
        slice_qp_y,
        slice_cb_qp_offset,
        slice_cr_qp_offset,
        cu_chroma_qp_offset_enabled_flag,
        slice_deblocking_filter_disabled_flag,
        slice_beta_offset_div2,
        slice_tc_offset_div2,
        entry_point_offsets,
        header_size_bits,
        short_term_ref_pic_set_sps_flag,
        short_term_ref_pic_set_idx,
        short_term_rps,
        long_term_rps,
        slice_temporal_mvp_enabled_flag,
        num_ref_idx_l0_active_minus1,
        num_ref_idx_l1_active_minus1,
        mvd_l1_zero_flag,
        cabac_init_flag,
        collocated_from_l0_flag,
        collocated_ref_idx,
        max_num_merge_cand,
        ref_pic_list_modification,
        pred_weight_table,
        slice_loop_filter_across_slices_enabled_flag,
        nal_unit_type,
        temporal_id: 0,
        // IDR pictures have POC = 0 regardless of slice_pic_order_cnt_lsb
        // (which is actually not even coded for IDR). For non-IDR slices
        // the decoder will overwrite this with the full computed POC via
        // `compute_poc` once it has access to prev_tid0_poc.
        poc: 0,
    })
}

impl SliceHeader {
    /// Whether what must be the same in all slice segment headers of a
    /// picture (7.4.7.1) is the same.
    pub(crate) fn is_of_picture(&self, other: &SliceHeader) -> bool {
        let of_picture = |sh: &SliceHeader| {
            (
                (sh.nal_unit_type, sh.temporal_id),
                sh.slice_pic_parameter_set_id,
                sh.no_output_of_prior_pics_flag,
            )
        };
        let coded = |sh: &SliceHeader| {
            (
                (sh.pic_output_flag, sh.slice_pic_order_cnt_lsb),
                (
                    sh.short_term_ref_pic_set_sps_flag,
                    sh.short_term_ref_pic_set_idx,
                ),
                sh.slice_temporal_mvp_enabled_flag,
            )
        };
        of_picture(self) == of_picture(other)
            && coded(self) == coded(other)
            && self.short_term_rps == other.short_term_rps
            && self.long_term_rps == other.long_term_rps
    }
}

/// Parse `lt_ref_pic_set()` per spec 7.3.6.1 (semantics 7.4.7.1). Called
/// only when `sps.long_term_ref_pics_present_flag` is true and the slice
/// is non-IDR.
fn parse_lt_ref_pic_set(
    r: &mut BitstreamReader,
    sps: &Sps,
) -> Result<LongTermRefPicSet, DecodeError> {
    let num_long_term_sps = if sps.num_long_term_ref_pics_sps > 0 {
        r.read_ue()?
    } else {
        0
    };
    let num_long_term_pics = r.read_ue()?;
    if num_long_term_sps > sps.num_long_term_ref_pics_sps {
        return Err(DecodeError::InvalidSyntax(
            "num_long_term_sps exceeds SPS count",
        ));
    }
    let total = num_long_term_sps.saturating_add(num_long_term_pics);
    if total as usize > crate::hevc::decode::sps::MAX_LONG_TERM_REF_PICS_SPS * 2 {
        return Err(DecodeError::InvalidSyntax(
            "long-term reference count out of range",
        ));
    }

    let mut set = LongTermRefPicSet {
        poc_lsb_lt: Vec::with_capacity(total as usize),
        used_by_curr_pic_lt_flag: Vec::with_capacity(total as usize),
        delta_poc_msb_present_flag: Vec::with_capacity(total as usize),
        delta_poc_msb_cycle_lt: Vec::with_capacity(total as usize),
        num_long_term_sps: num_long_term_sps as usize,
    };

    for i in 0..total {
        if i < num_long_term_sps {
            let lt_idx_sps = if sps.num_long_term_ref_pics_sps > 1 {
                read_index(r, sps.num_long_term_ref_pics_sps, "lt_idx_sps out of range")? as usize
            } else {
                0usize
            };
            if lt_idx_sps >= sps.lt_ref_pic_poc_lsb_sps.len() {
                return Err(DecodeError::InvalidSyntax("lt_idx_sps out of range"));
            }
            set.poc_lsb_lt.push(sps.lt_ref_pic_poc_lsb_sps[lt_idx_sps]);
            set.used_by_curr_pic_lt_flag
                .push(sps.used_by_curr_pic_lt_sps_flag[lt_idx_sps]);
        } else {
            set.poc_lsb_lt
                .push(r.read_bits(sps.log2_max_pic_order_cnt_lsb)?);
            set.used_by_curr_pic_lt_flag.push(r.read_bit()? == 1);
        }
        let msb_present = r.read_bit()? == 1;
        set.delta_poc_msb_present_flag.push(msb_present);
        if msb_present {
            set.delta_poc_msb_cycle_lt.push(r.read_ue()?);
        } else {
            set.delta_poc_msb_cycle_lt.push(0);
        }
    }
    Ok(set)
}

/// `pred_weight_table( )` (7.3.6.3, 7.4.7.3).
///
/// - `active_l0`, `active_l1`: the active entries of each list, at most 16. L1 only
///   counts for B slices.
/// - The flags are coded for every entry: no list here has the current picture or
///   one of another layer.
/// - `chroma_format_idc` 0 stands for ChromaArrayType 0, which has no chroma part.
/// - An entry without its flag has the weight 1 << log2 of the denominator, and
///   offset 0.
/// - `high_precision_offsets` is the SPS's flag; with it WpOffsetHalfRangeY and
///   WpOffsetHalfRangeC follow the bit depths.
///
/// Damage to report, each as `DecodeError::InvalidSyntax`, before any arithmetic
/// that could overflow (`read_ue` and `read_se` return up to 32 bits):
/// - luma_log2_weight_denom above 7: "luma_log2_weight_denom > 7"
/// - ChromaLog2WeightDenom outside 0..=7: "chroma_log2_weight_denom out of range"
/// - a delta weight, luma offset or delta chroma offset outside its range in
///   7.4.7.3: "pred_weight_table value out of range"
/// - more than 24 flags in both lists, those for chroma counted twice:
///   "pred_weight_table with too many weights"
fn parse_pred_weight_table(
    r: &mut BitstreamReader,
    slice_type: SliceType,
    active_l0: u32,
    active_l1: u32,
    chroma_format_idc: u32,
    sps: &Sps,
) -> Result<PredWeightTable, DecodeError> {
    let high_precision_offsets = sps.range.high_precision_offsets_enabled_flag;
    let luma_denom = r.read_ue()?;
    if luma_denom > 7 {
        return Err(DecodeError::InvalidSyntax("luma_log2_weight_denom > 7"));
    }
    let chroma_denom = if chroma_format_idc != 0 {
        let denom = i64::from(luma_denom) + i64::from(r.read_se()?);
        if !(0..=7).contains(&denom) {
            return Err(DecodeError::InvalidSyntax(
                "chroma_log2_weight_denom out of range",
            ));
        }
        Some(denom as u8)
    } else {
        None
    };
    // WpOffsetHalfRangeY and WpOffsetHalfRangeC (7-33, 7-34).
    let half_range = |bit_depth: u8| {
        1i32 << if high_precision_offsets {
            bit_depth - 1
        } else {
            7
        }
    };
    let format = WeightFormat {
        luma_denom: luma_denom as u8,
        chroma_denom,
        luma_half_range: half_range(sps.bit_depth_luma),
        chroma_half_range: half_range(sps.bit_depth_chroma),
    };
    let l0 = parse_list_weights(r, active_l0, &format)?;
    let l1 = if slice_type == SliceType::B {
        parse_list_weights(r, active_l1, &format)?
    } else {
        ListWeights::default()
    };
    // sumWeightL0Flags and sumWeightL1Flags. That of a P slice has no second part.
    if l0.flags + l1.flags > 24 {
        return Err(DecodeError::InvalidSyntax(
            "pred_weight_table with too many weights",
        ));
    }
    Ok(PredWeightTable {
        luma_log2_weight_denom: format.luma_denom,
        chroma_log2_weight_denom: chroma_denom.unwrap_or(0),
        luma_weight_l0: l0.luma_weight,
        luma_offset_l0: l0.luma_offset,
        chroma_weight_l0: l0.chroma_weight,
        chroma_offset_l0: l0.chroma_offset,
        luma_weight_l1: l1.luma_weight,
        luma_offset_l1: l1.luma_offset,
        chroma_weight_l1: l1.chroma_weight,
        chroma_offset_l1: l1.chroma_offset,
        high_precision_offsets,
    })
}

/// What both lists of a `pred_weight_table( )` have in common.
struct WeightFormat {
    luma_denom: u8,
    /// ChromaLog2WeightDenom, if there is chroma.
    chroma_denom: Option<u8>,
    luma_half_range: i32,
    chroma_half_range: i32,
}

/// The weights and offsets of one list.
#[derive(Default)]
struct ListWeights {
    luma_weight: [i16; MAX_REFS],
    luma_offset: [i16; MAX_REFS],
    chroma_weight: [[i16; 2]; MAX_REFS],
    chroma_offset: [[i16; 2]; MAX_REFS],
    /// The sum of luma_weight_lX_flag + 2 * chroma_weight_lX_flag of all entries.
    flags: usize,
}

/// The part of `pred_weight_table( )` for one list with `entries` active entries.
fn parse_list_weights(
    r: &mut BitstreamReader,
    entries: u32,
    format: &WeightFormat,
) -> Result<ListWeights, DecodeError> {
    let entries = (entries as usize).min(MAX_REFS);
    let mut luma_flags = [false; MAX_REFS];
    for flag in &mut luma_flags[..entries] {
        *flag = r.read_bit()? == 1;
    }
    let mut chroma_flags = [false; MAX_REFS];
    if format.chroma_denom.is_some() {
        for flag in &mut chroma_flags[..entries] {
            *flag = r.read_bit()? == 1;
        }
    }

    // Every range in 7.4.7.3 goes from -limit to limit - 1.
    let mut read_within = |limit: i32| {
        let value = r.read_se()?;
        if (-limit..limit).contains(&value) {
            Ok(value)
        } else {
            Err(DecodeError::InvalidSyntax(
                "pred_weight_table value out of range",
            ))
        }
    };
    let set = |flags: &[bool]| flags.iter().filter(|&&flag| flag).count();
    let mut list = ListWeights {
        flags: set(&luma_flags) + 2 * set(&chroma_flags),
        ..ListWeights::default()
    };
    let chroma_denom = format.chroma_denom.unwrap_or(0);
    for i in 0..entries {
        list.luma_weight[i] = 1 << format.luma_denom;
        if luma_flags[i] {
            list.luma_weight[i] += read_within(128)? as i16;
            list.luma_offset[i] = read_within(format.luma_half_range)? as i16;
        }
        list.chroma_weight[i] = [1 << chroma_denom; 2];
        if chroma_flags[i] {
            let half = format.chroma_half_range;
            for c in 0..2 {
                list.chroma_weight[i][c] += read_within(128)? as i16;
                let delta = read_within(4 * half)?;
                // (7-58): the offset is coded as the difference from what the weight does to
                // the middle of the range.
                let moved = (half * i32::from(list.chroma_weight[i][c])) >> chroma_denom;
                list.chroma_offset[i][c] = (half + delta - moved).clamp(-half, half - 1) as i16;
            }
        }
    }
    Ok(list)
}

/// Helper for `byte_alignment()` since the bitstream reader does not expose
/// "is at byte boundary" directly.
fn at_byte_boundary(r: &BitstreamReader) -> bool {
    let (_, bit_offset) = r.position();
    bit_offset == 0
}

/// Reads an index into `n` things, coded as u(v) with Ceil( Log2( n ) ) bits (7.4.7.1,
/// 7.4.7.2): with `n` 1 there are none, and the index is 0.
///
/// - The result is below `n`. Anything else is damage, to report as
///   `DecodeError::InvalidSyntax(out_of_range)`, and so is `n` 0.
/// - `n` can be any other number of 32 bits. The end of the data is an error too
///   (that of `read_bits`).
fn read_index(
    r: &mut BitstreamReader,
    n: u32,
    out_of_range: &'static str,
) -> Result<u32, DecodeError> {
    let damaged = DecodeError::InvalidSyntax(out_of_range);
    let Some(largest) = n.checked_sub(1) else {
        return Err(damaged);
    };
    // Ceil( Log2( n ) ) is the number of bits that the largest index takes.
    let index = r.read_bits((u32::BITS - largest.leading_zeros()) as u8)?;
    if index > largest {
        return Err(damaged);
    }
    Ok(index)
}

/// `ref_pic_lists_modification( )` (7.3.6.2, 7.4.7.2).
///
/// - `num_poc_total_curr`: NumPicTotalCurr (NumPocTotalCurr in the first edition), above 1.
///   It gives the number of bits of each list entry, for which there is `read_index`.
/// - `num_ref_idx_l0_active_minus1`, `num_ref_idx_l1_active_minus1`: at most 14
/// - The part for list 1 is only there for B slices.
/// - A list without its flag has no entries in the result. With it, there is one for
///   each active entry of the list.
/// - Damage to report, each as `DecodeError::InvalidSyntax`: an entry that isn't below
///   NumPicTotalCurr, "list_entry_l0 out of range" or "list_entry_l1 out of range"
fn parse_ref_pic_list_modification(
    r: &mut BitstreamReader,
    slice_type: SliceType,
    num_poc_total_curr: u32,
    num_ref_idx_l0_active_minus1: u32,
    num_ref_idx_l1_active_minus1: u32,
) -> Result<RefPicListModification, DecodeError> {
    // The flag of a list and its entries, which are as many as the list has if the flag is set.
    let mut list = |active_minus1: u32, out_of_range: &'static str| {
        let flag = r.read_bit()? == 1;
        let entries = if flag { active_minus1 + 1 } else { 0 };
        let entries: Result<Vec<u32>, DecodeError> = (0..entries)
            .map(|_| read_index(r, num_poc_total_curr, out_of_range))
            .collect();
        Ok::<_, DecodeError>((flag, entries?))
    };
    let (flag_l0, list_entry_l0) =
        list(num_ref_idx_l0_active_minus1, "list_entry_l0 out of range")?;
    let (flag_l1, list_entry_l1) = if slice_type == SliceType::B {
        list(num_ref_idx_l1_active_minus1, "list_entry_l1 out of range")?
    } else {
        (false, Vec::new())
    };
    Ok(RefPicListModification {
        ref_pic_list_modification_flag_l0: flag_l0,
        list_entry_l0,
        ref_pic_list_modification_flag_l1: flag_l1,
        list_entry_l1,
    })
}

/// offset_len_minus1 and entry_point_offset_minus1[ ] (7.3.6.1, 7.4.7.1).
///
/// - `num_entry_point_offsets`: above 0, and not more than the picture can have
/// - The result has one number for each: the place of the first byte of subset 1, 2, ...
///   counted from the first byte of the slice segment data (firstByte[ k ] in 7.4.7.1).
///   Bytes of emulation prevention count, as in the standard.
/// - Damage to report, each as `DecodeError::InvalidSyntax`:
///   - offset_len_minus1 above 31: "offset_len_minus1 out of range [0, 31]"
///   - a place that needs more than 32 bits: "entry_point_offset overflow". A single
///     entry can be 0xffff_ffff.
/// - Whether a place lies within the data isn't checked here: the decoder does that.
fn parse_entry_points(
    r: &mut BitstreamReader,
    num_entry_point_offsets: u32,
) -> Result<Vec<u32>, DecodeError> {
    let offset_len_minus1 = r.read_ue()?;
    if offset_len_minus1 > 31 {
        return Err(DecodeError::InvalidSyntax(
            "offset_len_minus1 out of range [0, 31]",
        ));
    }
    // firstByte[ k ] (7-55) is the sum of the lengths of all subsets before k.
    let mut first_byte = 0u32;
    (0..num_entry_point_offsets)
        .map(|_| {
            let entry_point_offset_minus1 = r.read_bits(offset_len_minus1 as u8 + 1)?;
            first_byte = entry_point_offset_minus1
                .checked_add(1)
                .and_then(|length| first_byte.checked_add(length))
                .ok_or(DecodeError::InvalidSyntax("entry_point_offset overflow"))?;
            Ok(first_byte)
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::hevc::decode::test_support::BitWriter;

    /// Hand-built minimal SPS/PPS that matches the fixture's gating
    /// flags, used to keep these tests independent of the parameter set
    /// parsers (which we already test elsewhere).
    pub(crate) fn minimal_pps() -> Pps {
        Pps {
            end: None,
            pps_pic_parameter_set_id: 0,
            pps_seq_parameter_set_id: 0,
            dependent_slice_segments_enabled_flag: false,
            output_flag_present_flag: false,
            num_extra_slice_header_bits: 0,
            sign_data_hiding_enabled_flag: false,
            cabac_init_present_flag: false,
            num_ref_idx_l0_default_active_minus1: 0,
            num_ref_idx_l1_default_active_minus1: 0,
            init_qp: 26,
            constrained_intra_pred_flag: false,
            transform_skip_enabled_flag: false,
            cu_qp_delta_enabled_flag: true,
            diff_cu_qp_delta_depth: 0,
            pps_cb_qp_offset: 0,
            pps_cr_qp_offset: 0,
            pps_slice_chroma_qp_offsets_present_flag: false,
            weighted_pred_flag: false,
            weighted_bipred_flag: false,
            transquant_bypass_enabled_flag: false,
            tiles_enabled_flag: false,
            entropy_coding_sync_enabled_flag: false,
            num_tile_columns: 1,
            num_tile_rows: 1,
            uniform_spacing_flag: true,
            column_width_minus1: Vec::new(),
            row_height_minus1: Vec::new(),
            loop_filter_across_tiles_enabled_flag: true,
            column_widths_in_ctbs: vec![1],
            row_heights_in_ctbs: vec![1],
            pps_loop_filter_across_slices_enabled_flag: true,
            deblocking_filter_control_present_flag: true,
            deblocking_filter_override_enabled_flag: false,
            pps_deblocking_filter_disabled_flag: true,
            pps_beta_offset_div2: 0,
            pps_tc_offset_div2: 0,
            pps_scaling_list_data_present_flag: false,
            scaling_list: None,
            lists_modification_present_flag: false,
            log2_parallel_merge_level_minus2: 0,
            slice_segment_header_extension_present_flag: false,
            chroma_qp_offset_list_enabled_flag: false,
            chroma_qp_offset_list_len_minus1: 0,
            cb_qp_offset_list: [0i32; 6],
            cr_qp_offset_list: [0i32; 6],
            diff_cu_chroma_qp_offset_depth: 0,
            log2_max_transform_skip_block_size: 2,
            cross_component_prediction_enabled_flag: false,
            log2_sao_offset_scale_luma: 0,
            log2_sao_offset_scale_chroma: 0,
        }
    }

    pub(crate) fn minimal_sps() -> Sps {
        use crate::hevc::decode::profile_tier_level::ProfileTierLevel;
        Sps {
            end: None,
            sps_video_parameter_set_id: 0,
            sps_max_sub_layers_minus1: 0,
            sps_temporal_id_nesting_flag: true,
            profile_tier_level: ProfileTierLevel {
                general_profile_space: 0,
                general_tier_flag: false,
                general_profile_idc: 3,
                general_level_idc: 30,
            },
            sps_seq_parameter_set_id: 0,
            chroma_format_idc: 1,
            separate_colour_plane_flag: false,
            pic_width_in_luma_samples: 16,
            pic_height_in_luma_samples: 16,
            conf_win_left_offset: 0,
            conf_win_right_offset: 0,
            conf_win_top_offset: 0,
            conf_win_bottom_offset: 0,
            bit_depth_luma: 8,
            bit_depth_chroma: 8,
            log2_max_pic_order_cnt_lsb: 8,
            min_cb_log2_size_y: 3,
            ctb_log2_size_y: 4,
            ctb_size_y: 16,
            min_tb_log2_size_y: 2,
            max_tb_log2_size_y: 4,
            max_transform_hierarchy_depth_inter: 0,
            max_transform_hierarchy_depth_intra: 0,
            scaling_list_enabled_flag: false,
            scaling_list: None,
            amp_enabled_flag: false,
            sample_adaptive_offset_enabled_flag: false,
            pcm_enabled_flag: false,
            pcm_sample_bit_depth_luma: 8,
            pcm_sample_bit_depth_chroma: 8,
            log2_min_pcm_cb_size: 8,
            log2_max_pcm_cb_size: 0,
            pcm_loop_filter_disabled_flag: false,
            num_short_term_ref_pic_sets: 0,
            st_ref_pic_sets: Vec::new(),
            long_term_ref_pics_present_flag: false,
            num_long_term_ref_pics_sps: 0,
            lt_ref_pic_poc_lsb_sps: Vec::new(),
            used_by_curr_pic_lt_sps_flag: Vec::new(),
            sps_temporal_mvp_enabled_flag: true,
            strong_intra_smoothing_enabled_flag: false,
            sps_max_dec_pic_buffering_minus1: 0,
            sps_max_num_reorder_pics: 0,
            sps_max_latency_increase_plus1: 0,
            vui: Default::default(),
            range: Default::default(),
        }
    }

    #[test]
    fn test_parse_tiny_intra_slice_header() {
        // Slice RBSP from testdata/tiny_intra.h265 — 0xAD 0xC0 is the full
        // slice header (16 bits), the rest is the CABAC byte stream.
        let rbsp = [0xAD, 0xC0, 0xCE, 0x1F, 0xBF, 0x0B, 0x80];
        let sh =
            parse_slice_segment_header(&rbsp, NalUnitType::IdrNLp, &minimal_sps(), &minimal_pps())
                .expect("parse slice header");

        assert!(sh.first_slice_segment_in_pic_flag);
        assert!(!sh.no_output_of_prior_pics_flag);
        assert_eq!(sh.slice_pic_parameter_set_id, 0);
        assert_eq!(sh.slice_type, SliceType::I);
        assert_eq!(sh.slice_qp_delta, -1);
        assert_eq!(sh.slice_qp_y, 25); // init_qp 26 + (-1)
        assert!(!sh.slice_sao_luma_flag);
        assert!(!sh.slice_sao_chroma_flag);

        // Header is exactly 16 bits → CABAC stream begins at RBSP byte 2.
        assert_eq!(sh.header_size_bits, 16);

        // IDR slice → no ref_pic_list_modification was coded,
        // so all fields are at their default (disabled / empty) values.
        assert!(
            !sh.ref_pic_list_modification
                .ref_pic_list_modification_flag_l0
        );
        assert!(sh.ref_pic_list_modification.list_entry_l0.is_empty());
        assert!(
            !sh.ref_pic_list_modification
                .ref_pic_list_modification_flag_l1
        );
        assert!(sh.ref_pic_list_modification.list_entry_l1.is_empty());
    }

    /// What `pred_weight_table( )` has for one entry: the coded luma weight and
    /// offset, and those for Cb and Cr.
    type CodedWeights = (Option<(i32, i32)>, Option<[(i32, i32); 2]>);

    fn code_weights(w: &mut BitWriter, entries: &[CodedWeights], chroma: bool) {
        for (luma, _) in entries {
            w.bits(luma.is_some() as u32, 1);
        }
        if chroma {
            for (_, c) in entries {
                w.bits(c.is_some() as u32, 1);
            }
        }
        for (luma, c) in entries {
            for &(weight, offset) in luma.iter().chain(c.iter().flatten()) {
                w.se(weight);
                w.se(offset);
            }
        }
    }

    fn sps_for_weights(bit_depth: u8, high_precision: bool) -> Sps {
        let mut sps = minimal_sps();
        sps.bit_depth_luma = bit_depth;
        sps.bit_depth_chroma = bit_depth;
        sps.range.high_precision_offsets_enabled_flag = high_precision;
        sps
    }

    /// Both lists, with values worked out by hand from 7.4.7.3: ChromaOffsetL0 is
    /// 128 + delta - ((128 * weight) >> denominator), within -128..=127.
    #[test]
    fn weights_of_both_lists() {
        let l0 = [
            (Some((-3, 10)), None),
            (None, Some([(4, -20), (-64, 511)])),
            (Some((127, -128)), Some([(127, 0), (-128, -512)])),
        ];
        let l1 = [(Some((1, 127)), Some([(0, 5), (0, -5)]))];
        let mut w = BitWriter::default();
        w.ue(6); // luma_log2_weight_denom
        w.se(-1); // delta_chroma_log2_weight_denom
        code_weights(&mut w, &l0, true);
        code_weights(&mut w, &l1, true);
        w.bits(0b101, 3);
        let data = w.finish();
        let sps = sps_for_weights(8, false);
        let mut r = BitstreamReader::new(&data);
        let table = parse_pred_weight_table(&mut r, SliceType::B, 3, 1, 1, &sps).unwrap();
        assert_eq!(r.read_bits(3), Ok(0b101), "where the table ends");
        assert_eq!(table.luma_log2_weight_denom, 6);
        assert_eq!(table.chroma_log2_weight_denom, 5);
        assert_eq!(table.luma_weight_l0[..3], [61, 64, 191]);
        assert_eq!(table.luma_offset_l0[..3], [10, 0, -128]);
        assert_eq!(
            table.chroma_weight_l0[..3],
            [[32, 32], [36, -32], [159, -96]]
        );
        // 128 - 20 - 144 = -36; 128 + 511 + 128 is cut to 127; 128 - 636 to -128;
        // 128 - 512 + 384 = 0.
        assert_eq!(table.chroma_offset_l0[..3], [[0, 0], [-36, 127], [-128, 0]]);
        assert_eq!(table.luma_weight_l1[0], 65);
        assert_eq!(table.luma_offset_l1[0], 127);
        assert_eq!(table.chroma_weight_l1[0], [32, 32]);
        assert_eq!(table.chroma_offset_l1[0], [5, -5]);
        assert!(!table.high_precision_offsets);
    }

    /// P slices have no second list; ChromaArrayType 0 has no chroma.
    #[test]
    fn weights_without_chroma_or_list_1() {
        let mut w = BitWriter::default();
        w.ue(7);
        code_weights(&mut w, &[(Some((1, 2)), None), (None, None)], false);
        w.bits(1, 1);
        let data = w.finish();
        let mut r = BitstreamReader::new(&data);
        let sps = sps_for_weights(8, false);
        let table = parse_pred_weight_table(&mut r, SliceType::P, 2, 9, 0, &sps).unwrap();
        assert_eq!(r.read_bit(), Ok(1));
        assert_eq!(table.luma_weight_l0[..2], [129, 128]);
        assert_eq!(table.luma_offset_l0[..2], [2, 0]);
    }

    /// Offsets reach half of the sample range with high_precision_offsets_enabled_flag, -128..=127
    /// without it whatever the bit depth.
    #[test]
    fn weight_ranges_follow_the_bit_depth() {
        let out_of_range = DecodeError::InvalidSyntax("pred_weight_table value out of range");
        for (bit_depth, high, half) in [
            (8, true, 128),
            (10, true, 512),
            (12, true, 2048),
            (10, false, 128),
            (12, false, 128),
        ] {
            let sps = sps_for_weights(bit_depth, high);
            let parse = |entry: CodedWeights| {
                let mut w = BitWriter::default();
                w.ue(0);
                w.se(0);
                code_weights(&mut w, &[entry], true);
                let data = w.finish();
                let mut r = BitstreamReader::new(&data);
                parse_pred_weight_table(&mut r, SliceType::P, 1, 0, 1, &sps)
            };
            for offset in [-half, half - 1] {
                let table = parse((Some((0, offset)), None)).unwrap();
                assert_eq!(i32::from(table.luma_offset_l0[0]), offset);
            }
            for delta in [-4 * half, 4 * half - 1, -7, 7] {
                let table = parse((None, Some([(0, delta), (3, 0)]))).unwrap();
                let cut = |offset: i32| offset.clamp(-half, half - 1) as i16;
                assert_eq!(
                    table.chroma_offset_l0[0],
                    [cut(delta), cut(half - 4 * half)]
                );
            }
            for bad in [
                (Some((0, half)), None),
                (Some((0, -half - 1)), None),
                (Some((128, 0)), None),
                (Some((-129, 0)), None),
                (None, Some([(0, 4 * half), (0, 0)])),
                (None, Some([(0, 0), (0, -4 * half - 1)])),
                (None, Some([(128, 0), (0, 0)])),
                (None, Some([(0, 0), (i32::MAX, 0)])),
            ] {
                assert_eq!(parse(bad).unwrap_err(), out_of_range, "{bad:?}");
            }
        }
    }

    /// At most 24 weights, where those of Cb and Cr count as two, in both lists together.
    #[test]
    fn too_many_weights() {
        let sps = minimal_sps();
        let all = [(Some((1, 0)), Some([(1, 0), (1, 0)])); 8];
        let luma = [(Some((1, 0)), None); 1];
        for (slice_type, l0, l1, fits) in [
            (SliceType::P, &all[..], &luma[..], true),
            (SliceType::B, &all[..7], &luma[..], true),
            (SliceType::B, &all[..], &luma[..], false),
            (SliceType::B, &all[..4], &all[..4], true),
        ] {
            let mut w = BitWriter::default();
            w.ue(0);
            w.se(0);
            code_weights(&mut w, l0, true);
            code_weights(&mut w, l1, true);
            let data = w.finish();
            let mut r = BitstreamReader::new(&data);
            let (n0, n1) = (l0.len() as u32, l1.len() as u32);
            let table = parse_pred_weight_table(&mut r, slice_type, n0, n1, 1, &sps);
            let error = DecodeError::InvalidSyntax("pred_weight_table with too many weights");
            assert_eq!(table.err(), (!fits).then_some(error));
        }
    }

    #[test]
    fn weight_denominators_out_of_range() {
        let sps = minimal_sps();
        let luma = "luma_log2_weight_denom > 7";
        let chroma = "chroma_log2_weight_denom out of range";
        for (denom, delta, error) in [
            (8, 0, luma),
            (u32::MAX - 1, 0, luma),
            (7, 1, chroma),
            (0, -1, chroma),
            (7, i32::MAX, chroma),
            (0, -i32::MAX, chroma),
        ] {
            let mut w = BitWriter::default();
            w.ue(denom);
            w.se(delta);
            let data = w.finish();
            let mut r = BitstreamReader::new(&data);
            let table = parse_pred_weight_table(&mut r, SliceType::P, 1, 0, 1, &sps);
            assert_eq!(table.unwrap_err(), DecodeError::InvalidSyntax(error));
        }
    }

    /// Ceil( Log2( n ) ) bits for n things.
    #[test]
    fn indices_have_as_many_bits_as_they_need() {
        for (n, bits) in [
            (1, 0),
            (2, 1),
            (3, 2),
            (4, 2),
            (5, 3),
            (8, 3),
            (9, 4),
            (16, 4),
            (17, 5),
            (510, 9),
            (1 << 31, 31),
            ((1 << 31) + 1, 32),
            (u32::MAX, 32),
        ] {
            for index in [0, n / 2, n - 1] {
                let mut w = BitWriter::default();
                w.bits(index, bits);
                w.bits(0b101, 3);
                let data = w.finish();
                let mut r = BitstreamReader::new(&data);
                assert_eq!(read_index(&mut r, n, "too large"), Ok(index), "of {n}");
                assert_eq!(r.read_bits(3), Ok(0b101), "behind an index below {n}");
            }
            // All ones are too many, if n isn't a power of two.
            let ones = [0xff; 4];
            let mut r = BitstreamReader::new(&ones);
            let largest = ((1u64 << bits) - 1) as u32;
            let expected = if largest < n {
                Ok(largest)
            } else {
                Err(DecodeError::InvalidSyntax("too large"))
            };
            assert_eq!(read_index(&mut r, n, "too large"), expected, "of {n}");
        }
    }

    #[test]
    fn indices_that_cannot_be() {
        let read = |data: &[u8], n| read_index(&mut BitstreamReader::new(data), n, "too large");
        assert_eq!(
            read(&[0; 8], 0),
            Err(DecodeError::InvalidSyntax("too large"))
        );
        assert_eq!(read(&[], 0), Err(DecodeError::InvalidSyntax("too large")));
        assert_eq!(read(&[], 1), Ok(0));
        assert_eq!(
            read(&[0xc0], 3),
            Err(DecodeError::InvalidSyntax("too large"))
        );
        // The end of the data
        let end = BitstreamReader::new(&[]).read_bits(1).unwrap_err();
        assert_eq!(read(&[], 2), Err(end.into()));
        assert_eq!(read(&[0], 257), Err(end.into()));
    }

    /// A list for `code_lists`: its entries, if the flag is set.
    type CodedList<'a> = Option<&'a [u32]>;

    fn code_lists(lists: &[CodedList], bits: u32) -> BitWriter {
        let mut w = BitWriter::default();
        for list in lists {
            w.bits(u32::from(list.is_some()), 1);
            for &entry in list.iter().copied().flatten() {
                w.bits(entry, bits);
            }
        }
        w
    }

    #[test]
    fn list_entries_follow_the_syntax() {
        use SliceType::{B, P};
        let long: Vec<u32> = (0..15).map(|i| i * 7 % 16).collect();
        let cases: [(SliceType, u32, u32, &[CodedList]); 8] = [
            (P, 2, 1, &[None]),
            (P, 2, 1, &[Some(&[1, 0, 1])]),
            (P, 3, 2, &[Some(&[2])]),
            (B, 3, 2, &[None, None]),
            (B, 3, 2, &[Some(&[2, 2]), None]),
            (B, 5, 3, &[None, Some(&[4, 0, 3])]),
            (B, 5, 3, &[Some(&[4, 1]), Some(&[0, 4, 3, 2])]),
            (B, 16, 4, &[Some(&long), Some(&long)]),
        ];
        for (slice_type, num_pic_total_curr, bits, lists) in cases {
            let mut w = code_lists(lists, bits);
            w.bits(0b01, 2);
            let data = w.finish();
            let mut r = BitstreamReader::new(&data);
            let entries = |n: usize| lists.get(n).copied().flatten().unwrap_or(&[]);
            // The number of active entries of a list without its flag doesn't matter.
            let active = |n: usize| entries(n).len().checked_sub(1).unwrap_or(14) as u32;
            let parsed = parse_ref_pic_list_modification(
                &mut r,
                slice_type,
                num_pic_total_curr,
                active(0),
                active(1),
            )
            .unwrap();
            assert_eq!(r.read_bits(2), Ok(0b01), "where {lists:?} ends");
            let flag = |n: usize| lists.get(n).is_some_and(|list| list.is_some());
            assert_eq!(parsed.ref_pic_list_modification_flag_l0, flag(0));
            assert_eq!(parsed.ref_pic_list_modification_flag_l1, flag(1));
            assert_eq!(parsed.list_entry_l0, entries(0));
            assert_eq!(parsed.list_entry_l1, entries(1));
        }
    }

    #[test]
    fn damaged_list_entries() {
        let parse = |data: &[u8]| {
            let mut r = BitstreamReader::new(data);
            parse_ref_pic_list_modification(&mut r, SliceType::B, 5, 2, 1)
        };
        let l0 = "list_entry_l0 out of range";
        let l1 = "list_entry_l1 out of range";
        let cases: [([CodedList; 2], Option<&'static str>); 6] = [
            ([Some(&[4, 4, 4]), Some(&[4, 4])], None),
            ([Some(&[5, 4, 4]), Some(&[4, 4])], Some(l0)),
            ([Some(&[0, 0, 7]), Some(&[4, 4])], Some(l0)),
            ([Some(&[0, 0, 0]), Some(&[4, 5])], Some(l1)),
            ([None, Some(&[6, 0])], Some(l1)),
            ([Some(&[6, 0, 0]), Some(&[6, 0])], Some(l0)),
        ];
        for (lists, error) in cases {
            let data = code_lists(&lists, 3).finish();
            let error = error.map(DecodeError::InvalidSyntax);
            assert_eq!(parse(&data).err(), error, "{lists:?}");
        }
        // 17 bits: without the last byte, or more of them, the data ends in the middle.
        let data = code_lists(&cases[0].0, 3).finish();
        let end = BitstreamReader::new(&[]).read_bits(1).unwrap_err();
        for cut in 0..data.len() {
            assert_eq!(parse(&data[..cut]).err(), Some(end.into()), "{cut} bytes");
        }
    }

    fn entry_points(offset_len_minus1: u32, coded: &[u32]) -> Result<Vec<u32>, DecodeError> {
        let mut w = BitWriter::default();
        w.ue(offset_len_minus1);
        for &entry in coded {
            w.bits(entry, offset_len_minus1 + 1);
        }
        w.bits(0b10, 2);
        let data = w.finish();
        let mut r = BitstreamReader::new(&data);
        let places = parse_entry_points(&mut r, coded.len() as u32)?;
        assert_eq!(r.read_bits(2), Ok(0b10), "where they end");
        Ok(places)
    }

    /// firstByte[ k ] (7-55): each entry adds one more than its value.
    #[test]
    fn entry_points_are_sums() {
        assert_eq!(entry_points(0, &[0, 1, 1, 0]), Ok(vec![1, 3, 5, 6]));
        assert_eq!(entry_points(7, &[255]), Ok(vec![256]));
        assert_eq!(entry_points(9, &[1023, 0, 99]), Ok(vec![1024, 1025, 1125]));
        // 1 + 2 + ... + 300
        let coded: Vec<u32> = (0..300).collect();
        let places: Vec<u32> = (1..=300).map(|k| k * (k + 1) / 2).collect();
        assert_eq!(entry_points(8, &coded), Ok(places));
    }

    #[test]
    fn entry_points_to_the_end_of_32_bits() {
        let overflow = Err(DecodeError::InvalidSyntax("entry_point_offset overflow"));
        let max = u32::MAX;
        assert_eq!(entry_points(31, &[max - 1]), Ok(vec![max]));
        assert_eq!(entry_points(31, &[max - 2, 0]), Ok(vec![max - 1, max]));
        assert_eq!(entry_points(31, &[max]), overflow);
        assert_eq!(entry_points(31, &[0, max]), overflow);
        assert_eq!(entry_points(31, &[max - 1, 0]), overflow);
        assert_eq!(entry_points(31, &[1 << 31, 1 << 31, 5]), overflow);
    }

    #[test]
    fn damaged_entry_points() {
        let out_of_range = "offset_len_minus1 out of range [0, 31]";
        for len in [32, 255, 256, u32::MAX - 1] {
            let mut w = BitWriter::default();
            w.ue(len);
            w.bits(0, 32);
            let data = w.finish();
            let mut r = BitstreamReader::new(&data);
            let error = DecodeError::InvalidSyntax(out_of_range);
            assert_eq!(parse_entry_points(&mut r, 1), Err(error));
        }
        // As many as there can be, with the data ending after a few
        let end = BitstreamReader::new(&[]).read_bits(1).unwrap_err();
        for data in [&[][..], &[0xff], &[0x80, 0, 0]] {
            let mut r = BitstreamReader::new(data);
            assert_eq!(parse_entry_points(&mut r, u32::MAX), Err(end.into()));
        }
    }
}
