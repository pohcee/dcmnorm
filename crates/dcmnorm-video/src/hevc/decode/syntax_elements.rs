//! The syntax elements of slice data outside `residual_coding( )`: their binarizations (9.3.3) and
//! the contexts of their bins (9.3.4.2). What a context depends on outside the element is an
//! argument. Nothing else is read or checked here unless it says so.
//!
//! `pcm_flag`, `end_of_slice_segment_flag` and
//! `end_of_subset_one_bit` are `CabacReader::decode_terminate`.
//!
//! Damaged data can have any bins. No loop may run on for as long as they are 1, no shift may be as
//! wide as its type, and no sum may overflow.

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::motion::Mv;
use crate::hevc::decode::picture_state::{InterPredIdc, PartMode, PredMode};

/// Truncated Rice binarization with cRiceParam 0 (9.3.3.2): as many ones as the
/// value says, then a zero unless it is `c_max`. `bin` gets binIdx.
#[inline(always)]
fn truncated_unary(c_max: u32, mut bin: impl FnMut(u32) -> u32) -> u32 {
    (0..c_max).find(|&i| bin(i) == 0).unwrap_or(c_max)
}

/// k-th order Exp-Golomb binarization (9.3.3.3) in bypass bins. `None` if the
/// number doesn't fit into 32 bits; then the rest of the code isn't read.
fn exp_golomb(cabac: &mut CabacReader, k: u32) -> Option<u32> {
    // `ones` groups of 1 << k, 1 << ( k + 1 ) and so on come before this one.
    let ones = truncated_unary(32 - k, |_| cabac.decode_bypass());
    if ones == 32 - k {
        return None;
    }
    let before = ((1u32 << ones) - 1) << k;
    before.checked_add(cabac.decode_bypass_bits((k + ones) as u8))
}

// ---- sao( ), 7.3.8.3 ----

/// `sao_merge_left_flag` and `sao_merge_up_flag`.
pub fn sao_merge_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.sao_merge_flag[0]) == 1
}

/// `sao_type_idx_luma` and `sao_type_idx_chroma`.
pub fn sao_type_idx(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> u32 {
    // Truncated unary up to 2: the second bin is a bypass one.
    match cabac.decode_bin(&mut contexts.sao_type_idx[0]) {
        0 => 0,
        _ => 1 + cabac.decode_bypass(),
    }
}

/// `sao_offset_abs`; cMax depends on the component's bit depth (9.3.3, table of
/// binarizations).
pub fn sao_offset_abs(cabac: &mut CabacReader, bit_depth: u8) -> u32 {
    let c_max = (1 << (bit_depth.clamp(6, 10) - 5)) - 1;
    truncated_unary(c_max, |_| cabac.decode_bypass())
}

/// `sao_offset_sign`.
pub fn sao_offset_sign(cabac: &mut CabacReader) -> bool {
    cabac.decode_bypass() == 1
}

/// `sao_band_position`.
pub fn sao_band_position(cabac: &mut CabacReader) -> u32 {
    cabac.decode_bypass_bits(5)
}

/// `sao_eo_class_luma` and `sao_eo_class_chroma`.
pub fn sao_eo_class(cabac: &mut CabacReader) -> u32 {
    cabac.decode_bypass_bits(2)
}

// ---- coding_quadtree( ) and coding_unit( ), 7.3.8.4 and 7.3.8.5 ----

/// `split_cu_flag`. `left` and `above`: condLX of 9.3.4.2.2, whether that
/// neighbour is available and has a greater CtDepth than this node.
pub fn split_cu_flag(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    left: bool,
    above: bool,
) -> bool {
    let ctx_inc = usize::from(left) + usize::from(above);
    cabac.decode_bin(&mut contexts.split_cu_flag[ctx_inc]) == 1
}

/// `cu_transquant_bypass_flag`.
pub fn cu_transquant_bypass_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.cu_transquant_bypass_flag[0]) == 1
}

/// `cu_skip_flag`. `left` and `above`: condLX of 9.3.4.2.2, whether that
/// neighbour is available and skipped.
pub fn cu_skip_flag(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    left: bool,
    above: bool,
) -> bool {
    let ctx_inc = usize::from(left) + usize::from(above);
    cabac.decode_bin(&mut contexts.cu_skip_flag[ctx_inc]) == 1
}

/// `pred_mode_flag`.
pub fn pred_mode_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.pred_mode_flag[0]) == 1
}

/// `part_mode` (binarization in 9.3.3.7, meaning in 7.4.9.5), when it is
/// present. `amp`: `amp_enabled_flag`.
pub fn part_mode(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    pred_mode: PredMode,
    log2_cb_size: u8,
    min_cb_log2_size: u8,
    amp: bool,
) -> PartMode {
    let ctx = &mut contexts.part_mode;
    let at_smallest = log2_cb_size == min_cb_log2_size;
    if cabac.decode_bin(&mut ctx[0]) == 1 {
        return PartMode::Part2Nx2N;
    }
    if pred_mode == PredMode::Intra {
        return PartMode::PartNxN;
    }
    let horizontal = cabac.decode_bin(&mut ctx[1]) == 1;
    if at_smallest {
        // Only blocks larger than 8x8 have a third bin, and only after "00".
        return if horizontal {
            PartMode::Part2NxN
        } else if log2_cb_size == 3 || cabac.decode_bin(&mut ctx[2]) == 1 {
            PartMode::PartNx2N
        } else {
            PartMode::PartNxN
        };
    }
    let symmetric = !amp || cabac.decode_bin(&mut ctx[3]) == 1;
    match (horizontal, symmetric) {
        (true, true) => PartMode::Part2NxN,
        (false, true) => PartMode::PartNx2N,
        (true, false) => match cabac.decode_bypass() {
            0 => PartMode::Part2NxnU,
            _ => PartMode::Part2NxnD,
        },
        (false, false) => match cabac.decode_bypass() {
            0 => PartMode::PartnLx2N,
            _ => PartMode::PartnRx2N,
        },
    }
}

/// `prev_intra_luma_pred_flag`.
pub fn prev_intra_luma_pred_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.prev_intra_luma_pred_flag[0]) == 1
}

/// `mpm_idx`.
pub fn mpm_idx(cabac: &mut CabacReader) -> u32 {
    truncated_unary(2, |_| cabac.decode_bypass())
}

/// `rem_intra_luma_pred_mode`.
pub fn rem_intra_luma_pred_mode(cabac: &mut CabacReader) -> u32 {
    cabac.decode_bypass_bits(5)
}

/// `intra_chroma_pred_mode` (9.3.3.8).
pub fn intra_chroma_pred_mode(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> u32 {
    match cabac.decode_bin(&mut contexts.intra_chroma_pred_mode[0]) {
        0 => 4,
        _ => cabac.decode_bypass_bits(2),
    }
}

/// `rqt_root_cbf`.
pub fn rqt_root_cbf(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.rqt_root_cbf[0]) == 1
}

// ---- prediction_unit( ) and mvd_coding( ), 7.3.8.6 and 7.3.8.9 ----

/// `merge_flag`.
pub fn merge_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.merge_flag[0]) == 1
}

/// `merge_idx`. Less than MaxNumMergeCand; 0 without reading if that is 1
/// (7.3.8.6, 7.4.9.6).
pub fn merge_idx(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    max_num_merge_cand: u32,
) -> u32 {
    truncated_unary(max_num_merge_cand.saturating_sub(1), |bin_idx| {
        if bin_idx == 0 {
            cabac.decode_bin(&mut contexts.merge_idx[0])
        } else {
            cabac.decode_bypass()
        }
    })
}

/// `inter_pred_idc` (9.3.3.9) of a prediction block of `n_pb_w` x `n_pb_h`
/// samples in a coding unit of depth `ct_depth` (CtDepth).
pub fn inter_pred_idc(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    n_pb_w: u32,
    n_pb_h: u32,
    ct_depth: u8,
) -> InterPredIdc {
    let ctx = &mut contexts.inter_pred_idc;
    // 8x4 and 4x8 blocks can't be PRED_BI, and have no bin for it.
    if n_pb_w + n_pb_h != 12 && cabac.decode_bin(&mut ctx[usize::from(ct_depth.min(3))]) == 1 {
        return InterPredIdc::PredBi;
    }
    match cabac.decode_bin(&mut ctx[4]) {
        0 => InterPredIdc::PredL0,
        _ => InterPredIdc::PredL1,
    }
}

/// `ref_idx_l0` and `ref_idx_l1`. Less than `num_ref_idx_active`, the number
/// of entries of that list in use; 0 without reading if that is 1 (or 0).
pub fn ref_idx(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    num_ref_idx_active: u32,
) -> u32 {
    truncated_unary(
        num_ref_idx_active.saturating_sub(1),
        |bin_idx| match contexts.ref_idx.get_mut(bin_idx as usize) {
            Some(context) => cabac.decode_bin(context),
            None => cabac.decode_bypass(),
        },
    )
}

/// `mvp_l0_flag` and `mvp_l1_flag`.
pub fn mvp_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.mvp_flag[0]) == 1
}

/// `mvd_coding( )` as a whole: lMvd (7.4.9.9).
///
/// Damage to report: differences have 16 bits (7.4.9.9). When the k-th order
/// Exp-Golomb code of `abs_mvd_minus2` (9.3.3.3) is for a number that doesn't
/// fit, call `cabac.set_fault("a motion vector difference out of range")` and
/// go on with any value.
pub fn mvd_coding(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> Mv {
    let greater0 = [(); 2].map(|_| cabac.decode_bin(&mut contexts.abs_mvd_greater0_flag[0]) == 1);
    let greater1 = greater0
        .map(|greater0| greater0 && cabac.decode_bin(&mut contexts.abs_mvd_greater1_flag[0]) == 1);
    let mut component = |i: usize| {
        if !greater0[i] {
            return 0;
        }
        let abs_mvd_minus2 = if greater1[i] {
            exp_golomb(cabac, 1).map(i64::from)
        } else {
            Some(-1)
        };
        let negative = cabac.decode_bypass() == 1;
        let mvd = abs_mvd_minus2.map(|abs| if negative { -(abs + 2) } else { abs + 2 });
        match mvd.and_then(|mvd| i16::try_from(mvd).ok()) {
            Some(mvd) => mvd,
            None => {
                cabac.set_fault("a motion vector difference out of range");
                0
            }
        }
    };
    let (x, y) = (component(0), component(1));
    Mv { x, y }
}

// ---- transform_tree( ) and transform_unit( ), 7.3.8.8 to 7.3.8.15 ----

/// `split_transform_flag`.
pub fn split_transform_flag(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    log2_trafo_size: u8,
) -> bool {
    let ctx_inc = usize::from(5 - log2_trafo_size.clamp(3, 5));
    cabac.decode_bin(&mut contexts.split_transform_flag[ctx_inc]) == 1
}

/// `cbf_luma`.
pub fn cbf_luma(cabac: &mut CabacReader, contexts: &mut CabacContexts, trafo_depth: u8) -> bool {
    let ctx_inc = usize::from(trafo_depth == 0);
    cabac.decode_bin(&mut contexts.cbf_luma[ctx_inc]) == 1
}

/// `cbf_cb` and `cbf_cr`.
pub fn cbf_chroma(cabac: &mut CabacReader, contexts: &mut CabacContexts, trafo_depth: u8) -> bool {
    let ctx_inc = usize::from(trafo_depth.min(4));
    cabac.decode_bin(&mut contexts.cbf_chroma[ctx_inc]) == 1
}

/// `cu_qp_delta_abs` (9.3.3.10) and `cu_qp_delta_sign_flag`: CuQpDeltaVal
/// (7.3.8.14, 7.4.9.14). The caller checks its range, so that a long code must
/// give a number beyond it, not wrap around to one within.
pub fn cu_qp_delta(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> i32 {
    // The prefix is truncated unary up to 5: ctxInc is 0 for its first bin, and 1
    // for the others.
    let prefix = truncated_unary(5, |bin_idx| {
        cabac.decode_bin(&mut contexts.cu_qp_delta_abs[usize::from(bin_idx > 0)])
    });
    let suffix = match prefix {
        // i16::MAX is far out of range, as any code too long for 32 bits is.
        5 => exp_golomb(cabac, 0).map_or(i32::from(i16::MAX), |v| v.min(1 << 16) as i32),
        _ => 0,
    };
    let abs = prefix as i32 + suffix;
    if abs != 0 && cabac.decode_bypass() == 1 {
        -abs
    } else {
        abs
    }
}

/// `cu_chroma_qp_offset_flag`.
pub fn cu_chroma_qp_offset_flag(cabac: &mut CabacReader, contexts: &mut CabacContexts) -> bool {
    cabac.decode_bin(&mut contexts.cu_chroma_qp_offset_flag[0]) == 1
}

/// `cu_chroma_qp_offset_idx`, when it is present. At most `len_minus1`
/// (`chroma_qp_offset_list_len_minus1`).
pub fn cu_chroma_qp_offset_idx(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    len_minus1: u32,
) -> u32 {
    // All bins have the same context.
    truncated_unary(len_minus1, |_| {
        cabac.decode_bin(&mut contexts.cu_chroma_qp_offset_idx[0])
    })
}

/// `cross_comp_pred( )` (7.3.8.12) for `c` 0 (Cb) or 1 (Cr): ResScaleVal
/// (7.4.9.12).
pub fn cross_comp_pred(cabac: &mut CabacReader, contexts: &mut CabacContexts, c: usize) -> i32 {
    let log2_res_scale_abs_plus1 = truncated_unary(4, |bin_idx| {
        cabac.decode_bin(&mut contexts.log2_res_scale_abs_plus1[4 * c + bin_idx as usize])
    });
    if log2_res_scale_abs_plus1 == 0 {
        return 0;
    }
    let res_scale_abs = 1 << (log2_res_scale_abs_plus1 - 1);
    match cabac.decode_bin(&mut contexts.res_scale_sign_flag[c]) {
        0 => res_scale_abs,
        _ => -res_scale_abs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::slice::SliceType;

    /// A reader whose bypass bins are `bits`. With a range of 256 they are the
    /// bits of the data, behind the first one, which is 0 (9.3.4.3.6).
    fn with_bypass_bins<T>(bits: &str, read: impl FnOnce(&mut CabacReader) -> T) -> T {
        let mut data = vec![0u8; bits.len() / 8 + 8];
        for (i, bit) in bits.bytes().enumerate() {
            data[(i + 1) / 8] |= (bit - b'0') << (7 - (i + 1) % 8);
        }
        let mut cabac = CabacReader::new(&data, 0).unwrap();
        cabac.align_bypass();
        let value = read(&mut cabac);
        // Nothing more than `bits` was read.
        assert_eq!(cabac.decode_bypass_bits(8), 0);
        assert!(cabac.check().is_ok());
        value
    }

    /// The bin strings of 9.3.3.3, made by the loop there.
    fn eg_bins(mut value: u64, mut k: u32) -> String {
        let mut bins = String::new();
        while value >= 1 << k {
            bins.push('1');
            value -= 1 << k;
            k += 1;
        }
        bins.push('0');
        for i in (0..k).rev() {
            bins.push(if value >> i & 1 == 1 { '1' } else { '0' });
        }
        bins
    }

    #[test]
    fn exp_golomb_codes() {
        assert_eq!(eg_bins(0, 0), "0");
        assert_eq!(eg_bins(1, 0), "100");
        assert_eq!(eg_bins(5, 1), "1011");
        for k in 0..3 {
            for value in (0..70).chain([1000, 32766, 65535, 1 << 20, u64::from(u32::MAX - 8)]) {
                let decoded = with_bypass_bins(&eg_bins(value, k), |cabac| exp_golomb(cabac, k));
                assert_eq!(decoded.map(u64::from), Some(value), "order {k}");
            }
        }
        // All ones: it ends, and is no number.
        for k in 0..2 {
            assert_eq!(
                with_bypass_bins(&"1".repeat(32 - k), |cabac| exp_golomb(cabac, k as u32)),
                None
            );
        }
    }

    /// Table 9-43: the largest offset is 7 for 8 bits and 31 from 10 bits on.
    #[test]
    fn elements_in_bypass_bins() {
        for (bits, bit_depth, value) in [
            ("0", 8, 0),
            ("1110", 8, 3),
            ("1111111", 8, 7),
            ("1111111", 9, 15),
        ] {
            let bits = if bit_depth == 9 {
                &"1".repeat(15)
            } else {
                bits
            };
            let abs = with_bypass_bins(bits, |cabac| sao_offset_abs(cabac, bit_depth));
            assert_eq!(abs, value);
        }
        for bit_depth in [10, 12] {
            let bits = "1".repeat(31);
            let abs = with_bypass_bins(&bits, |cabac| sao_offset_abs(cabac, bit_depth));
            assert_eq!(abs, 31);
        }
        assert_eq!(with_bypass_bins("10110", sao_band_position), 22);
        assert_eq!(with_bypass_bins("10", sao_eo_class), 2);
        assert_eq!(with_bypass_bins("10011", rem_intra_luma_pred_mode), 19);
        for (bits, value) in [("0", 0), ("10", 1), ("11", 2)] {
            assert_eq!(with_bypass_bins(bits, mpm_idx), value);
        }
    }

    /// What comes out is in its range for any data.
    #[test]
    fn any_bins_give_a_value_in_range() {
        let mut seed = 7u32;
        for round in 0..2000 {
            let data: Vec<u8> = (0..40)
                .map(|_| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                    // Many ones, for long codes.
                    (seed >> 16) as u8
                        | if round % 2 == 0 {
                            (seed >> 24) as u8
                        } else {
                            0
                        }
                })
                .collect();
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let c = &mut CabacContexts::init(round % 52, SliceType::B, round % 3 == 0);
            assert!(merge_idx(&mut cabac, c, 5) < 5);
            assert_eq!(merge_idx(&mut cabac, c, 1), 0);
            assert_eq!(ref_idx(&mut cabac, c, 0), 0);
            assert!(ref_idx(&mut cabac, c, 16) < 16);
            assert!(intra_chroma_pred_mode(&mut cabac, c) <= 4);
            assert!(cu_chroma_qp_offset_idx(&mut cabac, c, 5) <= 5);
            assert!([0, 1, 2, 4, 8].contains(&cross_comp_pred(&mut cabac, c, 1).abs()));
            assert!(sao_type_idx(&mut cabac, c) <= 2);
            cu_qp_delta(&mut cabac, c);
            mvd_coding(&mut cabac, c);
            let part = part_mode(&mut cabac, c, PredMode::Inter, 3, 3, true);
            assert_ne!(part, PartMode::PartNxN);
        }
    }
}
