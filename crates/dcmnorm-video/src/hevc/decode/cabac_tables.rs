//! Tables for `cabac.rs`: the probability states of the arithmetic decoder and the first states of all
//! context variables.

/// rangeTabLps (table 9-52 in 9.3.4.3.2.1): the range of the least probable
/// symbol, by pStateIdx and qRangeIdx.
#[rustfmt::skip]
const RANGE_TAB_LPS: [[u8; 4]; 64] = [
    [128, 176, 208, 240], [128, 167, 197, 227], [128, 158, 187, 216], [123, 150, 178, 205],
    [116, 142, 169, 195], [111, 135, 160, 185], [105, 128, 152, 175], [100, 122, 144, 166],
    [ 95, 116, 137, 158], [ 90, 110, 130, 150], [ 85, 104, 123, 142], [ 81,  99, 117, 135],
    [ 77,  94, 111, 128], [ 73,  89, 105, 122], [ 69,  85, 100, 116], [ 66,  80,  95, 110],
    [ 62,  76,  90, 104], [ 59,  72,  86,  99], [ 56,  69,  81,  94], [ 53,  65,  77,  89],
    [ 51,  62,  73,  85], [ 48,  59,  69,  80], [ 46,  56,  66,  76], [ 43,  53,  63,  72],
    [ 41,  50,  59,  69], [ 39,  48,  56,  65], [ 37,  45,  54,  62], [ 35,  43,  51,  59],
    [ 33,  41,  48,  56], [ 32,  39,  46,  53], [ 30,  37,  43,  50], [ 29,  35,  41,  48],
    [ 27,  33,  39,  45], [ 26,  31,  37,  43], [ 24,  30,  35,  41], [ 23,  28,  33,  39],
    [ 22,  27,  32,  37], [ 21,  26,  30,  35], [ 20,  24,  29,  33], [ 19,  23,  27,  31],
    [ 18,  22,  26,  30], [ 17,  21,  25,  28], [ 16,  20,  23,  27], [ 15,  19,  22,  25],
    [ 14,  18,  21,  24], [ 14,  17,  20,  23], [ 13,  16,  19,  22], [ 12,  15,  18,  21],
    [ 12,  14,  17,  20], [ 11,  14,  16,  19], [ 11,  13,  15,  18], [ 10,  12,  15,  17],
    [ 10,  12,  14,  16], [  9,  11,  13,  15], [  9,  11,  12,  14], [  8,  10,  12,  14],
    [  8,   9,  11,  13], [  7,   9,  11,  12], [  7,   9,  10,  12], [  7,   8,  10,  11],
    [  6,   8,   9,  11], [  6,   7,   9,  10], [  6,   7,   8,   9], [  2,   2,   2,   2],
];

/// transIdxLps (table 9-53 in 9.3.4.3.2.2). transIdxMps is the next state up,
/// but 62 stays, and so does 63, which no context variable gets.
#[rustfmt::skip]
const TRANS_IDX_LPS: [u8; 64] = [
     0,  0,  1,  2,  2,  4,  4,  5,  6,  7,  8,  9,  9, 11, 11, 12,
    13, 13, 15, 15, 16, 16, 18, 18, 19, 19, 21, 21, 22, 22, 23, 24,
    24, 25, 26, 26, 27, 27, 28, 29, 29, 30, 30, 30, 31, 32, 32, 33,
    33, 33, 34, 34, 35, 35, 35, 36, 36, 36, 37, 37, 37, 38, 38, 63,
];

/// `RANGE_TAB_LPS` in one piece, by pStateIdx * 4 + qRangeIdx.
pub const LPS_RANGE: [u8; 256] = {
    let mut flat = [0; 256];
    let mut i = 0;
    while i < 256 {
        flat[i] = RANGE_TAB_LPS[i / 4][i % 4];
        i += 1;
    }
    flat
};

/// The context variable after a bin (9.3.4.3.2.2), by what it was before and
/// whether the bin was the least probable symbol: (pStateIdx * 2 + valMps) * 2 +
/// lps. The result is pStateIdx * 2 + valMps again.
pub const NEXT_STATE: [u8; 256] = {
    let mut next = [0; 256];
    let mut i = 0;
    while i < 256 {
        let (state, mps, lps) = (i / 4, i as u8 / 2 % 2, i % 2 == 1);
        next[i] = if lps {
            let mps = if state == 0 { 1 - mps } else { mps };
            TRANS_IDX_LPS[state] * 2 + mps
        } else if state < 62 {
            (state as u8 + 1) * 2 + mps
        } else {
            state as u8 * 2 + mps
        };
        i += 1;
    }
    next
};

/// initValue (9.3.2.2) of the context variables of a syntax element, for
/// initType 0, 1 and 2, in the order of ctxInc.
pub type InitValues<const N: usize> = [[u8; N]; 3];

/// For elements that I slices don't have, and so no values for initType 0.
const UNUSED: u8 = 154;

/// Table 9-5: `sao_merge_left_flag`, `sao_merge_up_flag`.
#[rustfmt::skip]
pub const SAO_MERGE_FLAG: InitValues<1> = [
    [153],
    [153],
    [153],
];

/// Table 9-6: `sao_type_idx_luma`, `sao_type_idx_chroma`.
#[rustfmt::skip]
pub const SAO_TYPE_IDX: InitValues<1> = [
    [200],
    [185],
    [160],
];

/// Table 9-7: `split_cu_flag`.
#[rustfmt::skip]
pub const SPLIT_CU_FLAG: InitValues<3> = [
    [139, 141, 157],
    [107, 139, 126],
    [107, 139, 126],
];

/// Table 9-8: `cu_transquant_bypass_flag`.
#[rustfmt::skip]
pub const CU_TRANSQUANT_BYPASS_FLAG: InitValues<1> = [
    [154],
    [154],
    [154],
];

/// Table 9-9: `cu_skip_flag`.
#[rustfmt::skip]
pub const CU_SKIP_FLAG: InitValues<3> = [
    [UNUSED, UNUSED, UNUSED],
    [197, 185, 201],
    [197, 185, 201],
];

/// Table 9-10: `pred_mode_flag`.
#[rustfmt::skip]
pub const PRED_MODE_FLAG: InitValues<1> = [
    [UNUSED],
    [149],
    [134],
];

/// Table 9-11: `part_mode`. An I slice has only the first.
#[rustfmt::skip]
pub const PART_MODE: InitValues<4> = [
    [184, UNUSED, UNUSED, UNUSED],
    [154, 139, 154, 154],
    [154, 139, 154, 154],
];

/// Table 9-12: `prev_intra_luma_pred_flag`.
#[rustfmt::skip]
pub const PREV_INTRA_LUMA_PRED_FLAG: InitValues<1> = [
    [184],
    [154],
    [183],
];

/// Table 9-13: `intra_chroma_pred_mode`.
#[rustfmt::skip]
pub const INTRA_CHROMA_PRED_MODE: InitValues<1> = [
    [63],
    [152],
    [152],
];

/// Table 9-14: `rqt_root_cbf`.
#[rustfmt::skip]
pub const RQT_ROOT_CBF: InitValues<1> = [
    [UNUSED],
    [79],
    [79],
];

/// Table 9-15: `merge_flag`.
#[rustfmt::skip]
pub const MERGE_FLAG: InitValues<1> = [
    [UNUSED],
    [110],
    [154],
];

/// Table 9-16: `merge_idx`.
#[rustfmt::skip]
pub const MERGE_IDX: InitValues<1> = [
    [UNUSED],
    [122],
    [137],
];

/// Table 9-17: `inter_pred_idc`.
#[rustfmt::skip]
pub const INTER_PRED_IDC: InitValues<5> = [
    [UNUSED, UNUSED, UNUSED, UNUSED, UNUSED],
    [95, 79, 63, 31, 31],
    [95, 79, 63, 31, 31],
];

/// Table 9-18: `ref_idx_l0`, `ref_idx_l1`.
#[rustfmt::skip]
pub const REF_IDX: InitValues<2> = [
    [UNUSED, UNUSED],
    [153, 153],
    [153, 153],
];

/// Table 9-19: `mvp_l0_flag`, `mvp_l1_flag`.
#[rustfmt::skip]
pub const MVP_FLAG: InitValues<1> = [
    [UNUSED],
    [168],
    [168],
];

/// Table 9-20: `split_transform_flag`.
#[rustfmt::skip]
pub const SPLIT_TRANSFORM_FLAG: InitValues<3> = [
    [153, 138, 138],
    [124, 138, 94],
    [224, 167, 122],
];

/// Table 9-21: `cbf_luma`.
#[rustfmt::skip]
pub const CBF_LUMA: InitValues<2> = [
    [111, 141],
    [153, 111],
    [153, 111],
];

/// Table 9-22: `cbf_cb`, `cbf_cr`. The fifth of each is ctxIdx 12 to 14.
#[rustfmt::skip]
pub const CBF_CHROMA: InitValues<5> = [
    [94, 138, 182, 154, 154],
    [149, 107, 167, 154, 154],
    [149, 92, 167, 154, 154],
];

/// Table 9-23: `abs_mvd_greater0_flag` (ctxIdx 0 and 2).
#[rustfmt::skip]
pub const ABS_MVD_GREATER0_FLAG: InitValues<1> = [
    [UNUSED],
    [140],
    [169],
];

/// Table 9-23: `abs_mvd_greater1_flag` (ctxIdx 1 and 3).
#[rustfmt::skip]
pub const ABS_MVD_GREATER1_FLAG: InitValues<1> = [
    [UNUSED],
    [198],
    [198],
];

/// Table 9-24: `cu_qp_delta_abs`.
#[rustfmt::skip]
pub const CU_QP_DELTA_ABS: InitValues<2> = [
    [154, 154],
    [154, 154],
    [154, 154],
];

/// Table 9-25: `transform_skip_flag`, for luma and for chroma.
#[rustfmt::skip]
pub const TRANSFORM_SKIP_FLAG: InitValues<2> = [
    [139, 139],
    [139, 139],
    [139, 139],
];

/// Table 9-26: `last_sig_coeff_x_prefix`.
#[rustfmt::skip]
pub const LAST_SIG_COEFF_X_PREFIX: InitValues<18> = [
    [
        110, 110, 124, 125, 140, 153, 125, 127, 140, 109, 111, 143, 127, 111,
         79, 108, 123,  63,
    ],
    [
        125, 110,  94, 110,  95,  79, 125, 111, 110,  78, 110, 111, 111,  95,
         94, 108, 123, 108,
    ],
    [
        125, 110, 124, 110,  95,  94, 125, 111, 111,  79, 125, 126, 111, 111,
         79, 108, 123,  93,
    ],
];

/// Table 9-27: `last_sig_coeff_y_prefix`.
#[rustfmt::skip]
pub const LAST_SIG_COEFF_Y_PREFIX: InitValues<18> = [
    [
        110, 110, 124, 125, 140, 153, 125, 127, 140, 109, 111, 143, 127, 111,
         79, 108, 123,  63,
    ],
    [
        125, 110,  94, 110,  95,  79, 125, 111, 110,  78, 110, 111, 111,  95,
         94, 108, 123, 108,
    ],
    [
        125, 110, 124, 110,  95,  94, 125, 111, 111,  79, 125, 126, 111, 111,
         79, 108, 123,  93,
    ],
];

/// Table 9-28: `coded_sub_block_flag`.
#[rustfmt::skip]
pub const CODED_SUB_BLOCK_FLAG: InitValues<4> = [
    [91, 171, 134, 141],
    [121, 140, 61, 154],
    [121, 140, 61, 154],
];

/// Table 9-29: `sig_coeff_flag`. The last two of each are ctxIdx 126 to 131, those for
/// `transform_skip_context_enabled_flag`, for luma and for chroma.
#[rustfmt::skip]
pub const SIG_COEFF_FLAG: InitValues<44> = [
    [
        111, 111, 125, 110, 110,  94, 124, 108, 124, 107, 125, 141, 179, 153,
        125, 107, 125, 141, 179, 153, 125, 107, 125, 141, 179, 153, 125, 140,
        139, 182, 182, 152, 136, 152, 136, 153, 136, 139, 111, 136, 139, 111,
        141, 111,
    ],
    [
        155, 154, 139, 153, 139, 123, 123,  63, 153, 166, 183, 140, 136, 153,
        154, 166, 183, 140, 136, 153, 154, 166, 183, 140, 136, 153, 154, 170,
        153, 123, 123, 107, 121, 107, 121, 167, 151, 183, 140, 151, 183, 140,
        140, 140,
    ],
    [
        170, 154, 139, 153, 139, 123, 123,  63, 124, 166, 183, 140, 136, 153,
        154, 166, 183, 140, 136, 153, 154, 166, 183, 140, 136, 153, 154, 170,
        153, 138, 138, 122, 121, 122, 121, 167, 151, 183, 140, 151, 183, 140,
        140, 140,
    ],
];

/// Table 9-30: `coeff_abs_level_greater1_flag`.
#[rustfmt::skip]
pub const COEFF_ABS_LEVEL_GREATER1_FLAG: InitValues<24> = [
    [
        140,  92, 137, 138, 140, 152, 138, 139, 153,  74, 149,  92, 139, 107,
        122, 152, 140, 179, 166, 182, 140, 227, 122, 197,
    ],
    [
        154, 196, 196, 167, 154, 152, 167, 182, 182, 134, 149, 136, 153, 121,
        136, 137, 169, 194, 166, 167, 154, 167, 137, 182,
    ],
    [
        154, 196, 167, 167, 154, 152, 167, 182, 182, 134, 149, 136, 153, 121,
        136, 122, 169, 208, 166, 167, 154, 152, 167, 182,
    ],
];

/// Table 9-31: `coeff_abs_level_greater2_flag`.
#[rustfmt::skip]
pub const COEFF_ABS_LEVEL_GREATER2_FLAG: InitValues<6> = [
    [138, 153, 136, 167, 152, 152],
    [107, 167, 91, 122, 107, 167],
    [107, 167, 91, 107, 107, 167],
];

/// Table 9-32: `explicit_rdpcm_flag`, for luma and for chroma.
#[rustfmt::skip]
pub const EXPLICIT_RDPCM_FLAG: InitValues<2> = [
    [UNUSED, UNUSED],
    [139, 139],
    [139, 139],
];

/// Table 9-33: `explicit_rdpcm_dir_flag`, for luma and for chroma.
#[rustfmt::skip]
pub const EXPLICIT_RDPCM_DIR_FLAG: InitValues<2> = [
    [UNUSED, UNUSED],
    [139, 139],
    [139, 139],
];

/// Table 9-34: `cu_chroma_qp_offset_flag`.
#[rustfmt::skip]
pub const CU_CHROMA_QP_OFFSET_FLAG: InitValues<1> = [
    [154],
    [154],
    [154],
];

/// Table 9-35: `cu_chroma_qp_offset_idx`.
#[rustfmt::skip]
pub const CU_CHROMA_QP_OFFSET_IDX: InitValues<1> = [
    [154],
    [154],
    [154],
];

/// Table 9-36: `log2_res_scale_abs_plus1`, four for Cb and four for Cr.
#[rustfmt::skip]
pub const LOG2_RES_SCALE_ABS_PLUS1: InitValues<8> = [
    [154, 154, 154, 154, 154, 154, 154, 154],
    [154, 154, 154, 154, 154, 154, 154, 154],
    [154, 154, 154, 154, 154, 154, 154, 154],
];

/// Table 9-37: `res_scale_sign_flag`, for Cb and for Cr.
#[rustfmt::skip]
pub const RES_SCALE_SIGN_FLAG: InitValues<2> = [
    [154, 154],
    [154, 154],
    [154, 154],
];

#[cfg(test)]
mod tests {
    use super::*;

    /// Table 9-52 falls slowly down each column, so that a mistyped value would
    /// stand out. The other symbol always keeps a range of at least 128: one bit
    /// is enough to renormalize it.
    #[test]
    fn ranges_fall_from_state_to_state() {
        for q in 0..4usize {
            for state in 0..62 {
                let (now, next) = (RANGE_TAB_LPS[state][q], RANGE_TAB_LPS[state + 1][q]);
                assert!(next <= now && now - next <= 14, "{state}, {q}");
                assert!(256 + 64 * q as u32 - now as u32 >= 128);
            }
            let sum: u32 = RANGE_TAB_LPS.iter().map(|row| row[q] as u32).sum();
            assert_eq!(sum, SUMS[q]);
        }
    }

    /// Column sums of table 9-52.
    const SUMS: [u32; 4] = [2699, 3331, 3936, 4548];

    /// 9.3.4.3.2.2, read off table 9-53.
    #[test]
    fn states_change_as_in_the_table() {
        let next = |state: usize, mps: usize, lps: usize| {
            let value = NEXT_STATE[(state * 2 + mps) * 2 + lps];
            (value / 2, value % 2)
        };
        assert_eq!(next(0, 0, 0), (1, 0));
        // Only state 0 changes its most probable symbol.
        assert_eq!(next(0, 0, 1), (0, 1));
        assert_eq!(next(0, 1, 1), (0, 0));
        assert_eq!(next(1, 1, 1), (0, 1));
        assert_eq!(next(16, 0, 1), (13, 0));
        assert_eq!(next(61, 1, 0), (62, 1));
        assert_eq!(next(62, 1, 0), (62, 1));
        assert_eq!(next(62, 0, 1), (38, 0));
    }
}
