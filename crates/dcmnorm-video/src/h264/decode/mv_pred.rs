//! Motion vector prediction and direct mode derivation.
//!
//! Contains MV prediction (median, directional), spatial/temporal direct mode,
//! MV neighbor lookups, skip MV derivation, and weighted prediction context.

use std::sync::Arc;

use crate::h264::decode::dpb::{DecodedPicture, Motion, PictureStructure, ViewSource};
use crate::h264::decode::pixel::Pixel;
use crate::h264::decode::residual::OFFSET_TO_BLOCK;
use crate::h264::decode::slice::PredWeightTable;

pub(crate) type DirectMvResult = ([i16; 2], [i16; 2], i8, i8, bool, bool);

/// MBAFF context for neighbor derivation. Passed to MV prediction functions.
#[derive(Clone, Copy)]
pub(crate) struct MbaffCtx<'a> {
    pub mbaff: bool,
    pub mb_field_decoding: &'a [bool],
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn predict_mv_sub(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    px: usize,
    py: usize,
    spw: usize,
    _sph: usize,
    ref_idx: i8,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mctx: MbaffCtx,
) -> (i16, i16) {
    let a = get_mv_neighbor_left_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py,
        px,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );
    let b = get_mv_neighbor_above_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py,
        px,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );
    let c = get_mv_neighbor_above_right_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py,
        px,
        spw,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    )
    .or_else(|| {
        get_mv_neighbor_above_left_mbaff(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            py,
            px,
            mb_slice_id,
            cur_slice_id,
            mctx.mbaff,
            mctx.mb_field_decoding,
        )
    });

    let [x, y] = median_prediction(a, b, c, ref_idx);
    (x, y)
}

/// Safely index a ref pic list, clamping out-of-range indices to the last entry.
/// Returns `None` if the list is empty (malformed bitstream).
#[inline]
pub(crate) fn ref_pic_safe(list: &[Arc<DecodedPicture>], idx: i8) -> Option<&Arc<DecodedPicture>> {
    if list.is_empty() {
        return None;
    }
    Some(&list[(idx.max(0) as usize).min(list.len() - 1)])
}

/// Bundles weighted prediction parameters for a slice, avoiding long argument lists.
pub(crate) struct WeightContext<'a> {
    pub(crate) weighting: u8,
    pub(crate) wt: Option<&'a PredWeightTable>,
    pub(crate) implicit_weights: &'a [Vec<i32>],
    /// MBAFF field MBs: implicit weights per MB parity over field ref_idx
    pub(crate) implicit_weights_field: &'a [Vec<Vec<i32>>; 2],
}

/// Weighted prediction for one macroblock: `field` is the MB's parity
/// (0 = top) when it is an MBAFF field MB, whose ref_idx address fields.
#[derive(Clone, Copy)]
pub(crate) struct MbWeights<'a> {
    ctx: &'a WeightContext<'a>,
    field: Option<usize>,
}

impl<'a> WeightContext<'a> {
    /// Weighting for macroblock `mb_idx`; `field_mb` is true for an MBAFF
    /// field MB.
    pub(crate) fn mb(&'a self, field_mb: bool, mb_idx: usize) -> MbWeights<'a> {
        MbWeights {
            ctx: self,
            field: field_mb.then_some(mb_idx % 2),
        }
    }
}

impl MbWeights<'_> {
    /// Explicit weight table index: a field MB's ref_idx addresses fields,
    /// two per table entry (spec 8.4.2.3: refIdxL0WP = refIdxL0 >> 1).
    #[inline]
    fn wp_idx(&self, ref_idx: usize) -> usize {
        if self.field.is_some() {
            ref_idx >> 1
        } else {
            ref_idx
        }
    }

    /// Apply weighted uni-prediction in place. No-op if weighting != 1.
    #[inline]
    pub(crate) fn apply_uni<P: Pixel>(
        &self,
        pred: &mut [P],
        list: usize,
        ref_idx: usize,
        is_chroma: bool,
        chroma_comp: usize,
    ) {
        self.ctx
            .apply_uni(pred, list, self.wp_idx(ref_idx), is_chroma, chroma_comp);
    }

    /// Weighted bi-prediction of this MB (plain average when unweighted).
    #[allow(clippy::too_many_arguments)]
    #[inline]
    pub(crate) fn apply_bi<P: Pixel>(
        &self,
        pred_l0: &[P],
        pred_l1: &[P],
        output: &mut [P],
        ref_idx_l0: usize,
        ref_idx_l1: usize,
        is_chroma: bool,
        chroma_comp: usize,
    ) {
        match (self.ctx.weighting, self.field) {
            (2, Some(p)) => {
                let w0 = self.ctx.implicit_weights_field[p]
                    .get(ref_idx_l0)
                    .and_then(|row| row.get(ref_idx_l1));
                match w0 {
                    Some(&w0) => P::weighted_bi_implicit(pred_l0, pred_l1, output, w0, 64 - w0),
                    None => P::bi_pred_avg(pred_l0, pred_l1, output),
                }
            }
            _ => self.ctx.apply_bi(
                pred_l0,
                pred_l1,
                output,
                self.wp_idx(ref_idx_l0),
                self.wp_idx(ref_idx_l1),
                is_chroma,
                chroma_comp,
            ),
        }
    }
}

impl WeightContext<'_> {
    fn apply_uni<P: Pixel>(
        &self,
        pred: &mut [P],
        list: usize,
        ref_idx: usize,
        is_chroma: bool,
        chroma_comp: usize,
    ) {
        if self.weighting != 1 {
            return;
        }
        let wt = match self.wt {
            Some(w) => w,
            None => return,
        };
        let refs = if list == 0 { &wt.l0 } else { &wt.l1 };
        if ref_idx >= refs.len() {
            return;
        }
        let rw = &refs[ref_idx];
        if is_chroma {
            P::weighted_uni(
                pred,
                wt.chroma_log2_weight_denom,
                rw.chroma_weight[chroma_comp],
                rw.chroma_offset[chroma_comp],
            );
        } else {
            P::weighted_uni(
                pred,
                wt.luma_log2_weight_denom,
                rw.luma_weight,
                rw.luma_offset,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_bi<P: Pixel>(
        &self,
        pred_l0: &[P],
        pred_l1: &[P],
        output: &mut [P],
        ref_idx_l0: usize,
        ref_idx_l1: usize,
        is_chroma: bool,
        chroma_comp: usize,
    ) {
        match self.weighting {
            1 => {
                let wt = match self.wt {
                    Some(w) => w,
                    None => {
                        P::bi_pred_avg(pred_l0, pred_l1, output);
                        return;
                    }
                };
                let rw0 = wt.l0.get(ref_idx_l0);
                let rw1 = wt.l1.get(ref_idx_l1);
                match (rw0, rw1) {
                    (Some(w0), Some(w1)) if is_chroma => {
                        P::weighted_bi(
                            pred_l0,
                            pred_l1,
                            output,
                            wt.chroma_log2_weight_denom,
                            w0.chroma_weight[chroma_comp],
                            w0.chroma_offset[chroma_comp],
                            w1.chroma_weight[chroma_comp],
                            w1.chroma_offset[chroma_comp],
                        );
                    }
                    (Some(w0), Some(w1)) => {
                        P::weighted_bi(
                            pred_l0,
                            pred_l1,
                            output,
                            wt.luma_log2_weight_denom,
                            w0.luma_weight,
                            w0.luma_offset,
                            w1.luma_weight,
                            w1.luma_offset,
                        );
                    }
                    _ => P::bi_pred_avg(pred_l0, pred_l1, output),
                }
            }
            2 => {
                if ref_idx_l0 < self.implicit_weights.len()
                    && ref_idx_l1 < self.implicit_weights[ref_idx_l0].len()
                {
                    let w0 = self.implicit_weights[ref_idx_l0][ref_idx_l1];
                    P::weighted_bi_implicit(pred_l0, pred_l1, output, w0, 64 - w0);
                } else {
                    P::bi_pred_avg(pred_l0, pred_l1, output);
                }
            }
            _ => P::bi_pred_avg(pred_l0, pred_l1, output),
        }
    }
}

/// Motion vector prediction for P_Skip macroblocks (spec 8.4.1.1).
///
/// Returns (0, 0) if either neighbor A (left) or B (above) is unavailable
/// or has ref_idx=0 with zero MV. Otherwise uses the standard median predictor.
pub(crate) fn predict_mv_skip(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mctx: MbaffCtx,
) -> (i16, i16) {
    let a = get_mv_neighbor_left_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        0,
        0,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );
    let b = get_mv_neighbor_above_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        0,
        0,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );

    // Spec 8.4.1.1: if A is unavailable or (refA==0 && mvA==(0,0)), OR
    // if B is unavailable or (refB==0 && mvB==(0,0)), then skip MV = (0,0).
    let a_zero = match a {
        None => true,
        Some((mv, ri)) => ri == 0 && mv[0] == 0 && mv[1] == 0,
    };
    let b_zero = match b {
        None => true,
        Some((mv, ri)) => ri == 0 && mv[0] == 0 && mv[1] == 0,
    };
    if a_zero || b_zero {
        return (0, 0);
    }

    predict_mv(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        0,
        16,
        16,
        0,
        mb_slice_id,
        cur_slice_id,
        mctx,
    )
}

/// Derive spatial direct mode MVs with per-4x4-block co-located check.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub(crate) fn derive_spatial_direct_blk(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mv_store_l1: &[[i16; 2]],
    ref_idx_store_l1: &[i8],
    mb_idx: usize,
    mb_width: usize,
    col_pic: Option<&DecodedPicture>,
    col_blk: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    direct_8x8_inference_flag: bool,
    mctx: MbaffCtx,
    cur_poc: i32,
    cur_bottom: bool,
) -> DirectMvResult {
    let base = derive_spatial_direct_base(
        [
            (mv_store_l0, ref_idx_store_l0),
            (mv_store_l1, ref_idx_store_l1),
        ],
        mb_idx,
        mb_width,
        mb_slice_id,
        cur_slice_id,
        mctx,
    );
    apply_spatial_direct_col_zero(
        base,
        col_pic,
        mb_idx,
        col_blk,
        direct_8x8_inference_flag,
        mctx,
        cur_poc,
        cur_bottom,
    )
}

/// How the current picture and its co-located picture are coded (spec
/// Table 8-6), for mapping references and vertical motion.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ColKind {
    /// Same structure, or an MBAFF frame (per-MB frame/field handled by
    /// `colocated_pos`)
    Same,
    /// Frame picture, co-located field of a field pair (Fld_To_Frm)
    FrameFromField,
    /// Field picture, co-located frame (Frm_To_Fld, or a field MB pair of
    /// an MBAFF frame)
    FieldFromFrame,
    /// Field MB of an MBAFF frame, co-located field of a field pair (the
    /// field of the MB's parity, no vertical scaling)
    MbaffFieldFromField,
    /// Field picture, co-located field MB pair of an MBAFF frame (the MB of
    /// the current parity, no vertical scaling)
    FieldFromMbaffField,
}

/// The co-located picture whose motion direct mode reads, the index of
/// the co-located 4x4 block in it, and how it relates to the current
/// picture. `col_pic` is RefPicList1[0]; for a PAFF view the motion lives
/// in the picture(s) behind it (spec 8.4.1.2.1, Table 8-6):
/// - a frame picture with a field pair uses the field closer in POC, MB
///   `W * (mb_y / 2) + mb_x`, block row `2 * (mb_y % 2) + y8`;
/// - a field picture with a frame uses MB `2 * W * mb_y + mb_x + W * y8`,
///   block row `2 * y8` (in an MBAFF frame: the pair's MB of the current
///   parity when the pair is field coded, else that MB of the pair).
#[allow(clippy::too_many_arguments)]
pub(crate) fn locate_colocated<'a>(
    col_pic: &'a DecodedPicture,
    mb_idx: usize,
    blk: usize,
    direct_8x8_inference_flag: bool,
    mctx: MbaffCtx,
    cur_poc: i32,
    cur_bottom: bool,
) -> (&'a DecodedPicture, usize, ColKind) {
    let w = (col_pic.mb_width as usize).max(1);
    let (mb_x, mb_y) = (mb_idx % w, mb_idx / w);
    let (x8, y8) = ((blk / 4) & 1, blk / 8);
    match &col_pic.view_source {
        Some(ViewSource::Pair(fields)) if mctx.mbaff => {
            // MBAFF frame over a field pair: the fields hold the motion in
            // MB pair positions (field MB row = pair row)
            let pair = mb_idx / 2;
            let bottom = mb_idx % 2;
            if mctx.mb_field_decoding[pair] {
                const INFERENCE_MAP: [usize; 4] = [0, 5, 10, 15];
                let b = if direct_8x8_inference_flag {
                    INFERENCE_MAP[blk / 4]
                } else {
                    blk
                };
                return (&fields[bottom], pair * 16 + b, ColKind::MbaffFieldFromField);
            }
            let [top, bot] = fields;
            let parity = ((top.pic_order_cnt as i64 - cur_poc as i64).abs()
                >= (bot.pic_order_cnt as i64 - cur_poc as i64).abs())
                as usize;
            let row = 2 * bottom + y8;
            (
                &fields[parity],
                pair * 16 + OFFSET_TO_BLOCK[row][3 * x8],
                ColKind::FrameFromField,
            )
        }
        Some(ViewSource::Pair(fields)) => {
            let [top, bottom] = fields;
            let parity = ((top.pic_order_cnt as i64 - cur_poc as i64).abs()
                >= (bottom.pic_order_cnt as i64 - cur_poc as i64).abs())
                as usize;
            let col_mb = w * (mb_y / 2) + mb_x;
            let row = 2 * (mb_y % 2) + y8;
            (
                &fields[parity],
                col_mb * 16 + OFFSET_TO_BLOCK[row][3 * x8],
                ColKind::FrameFromField,
            )
        }
        Some(ViewSource::FieldOf(frame)) => {
            let mb_field = &frame.motion().mb_field;
            if !mb_field.is_empty() {
                // MBAFF frame: the field MB pair at the current MB's place
                let pair = mb_idx;
                if mb_field.get(pair).copied().unwrap_or(false) {
                    let col_mb = 2 * pair + cur_bottom as usize;
                    const INFERENCE_MAP: [usize; 4] = [0, 5, 10, 15];
                    let b = if direct_8x8_inference_flag {
                        INFERENCE_MAP[blk / 4]
                    } else {
                        blk
                    };
                    return (frame, col_mb * 16 + b, ColKind::FieldFromMbaffField);
                }
                let col_mb = 2 * pair + y8;
                return (
                    frame,
                    col_mb * 16 + OFFSET_TO_BLOCK[2 * y8][3 * x8],
                    ColKind::FieldFromFrame,
                );
            }
            let col_mb = 2 * w * mb_y + mb_x + w * y8;
            (
                frame,
                col_mb * 16 + OFFSET_TO_BLOCK[2 * y8][3 * x8],
                ColKind::FieldFromFrame,
            )
        }
        _ => (
            col_pic,
            colocated_pos(
                col_pic.field_poc,
                col_pic.motion(),
                mb_idx,
                blk,
                direct_8x8_inference_flag,
                mctx,
                cur_poc,
            ),
            ColKind::Same,
        ),
    }
}

/// Index into the co-located picture's per-4x4 motion arrays for 4x4 block
/// `blk` of `mb_idx` (spec 8.4.1.2.1, Table 8-6).
///
/// With `direct_8x8_inference_flag` each 8x8 uses its outer corner block. In
/// MBAFF, when the co-located pair and the current MB differ in frame/field
/// coding (inference is then mandatory, spec 7.4.2.1.1):
/// - frame MB, field pair: the co-located MB is the pair's field closer in
///   POC to the current picture (ties go to the bottom field), at block row
///   `2 * (mb_idx % 2) + y8`;
/// - field MB, frame pair: the upper 8x8s use the pair's top MB and the
///   lower ones its bottom MB, at block row `2 * y8`.
pub(crate) fn colocated_pos(
    col_field_poc: [i32; 2],
    col_motion: &Motion,
    mb_idx: usize,
    blk: usize,
    direct_8x8_inference_flag: bool,
    mctx: MbaffCtx,
    cur_poc: i32,
) -> usize {
    const INFERENCE_MAP: [usize; 4] = [0, 5, 10, 15];
    let pair = mb_idx / 2;
    if mctx.mbaff && direct_8x8_inference_flag && pair < col_motion.mb_field.len() {
        let cur_field = mctx.mb_field_decoding[pair];
        if cur_field != col_motion.mb_field[pair] {
            let (x8, y8) = ((blk / 4) & 1, blk / 8);
            let (col_mb, row) = if cur_field {
                (pair * 2 + y8, 2 * y8)
            } else {
                let [top, bottom] = col_field_poc;
                let parity = ((top as i64 - cur_poc as i64).abs()
                    >= (bottom as i64 - cur_poc as i64).abs())
                    as usize;
                (pair * 2 + parity, 2 * (mb_idx % 2) + y8)
            };
            return col_mb * 16 + OFFSET_TO_BLOCK[row][3 * x8];
        }
    }
    let effective_blk = if direct_8x8_inference_flag {
        INFERENCE_MAP[blk / 4]
    } else {
        blk
    };
    mb_idx * 16 + effective_blk
}

/// Derive the neighbor-based spatial direct result before colocated zero-MV refinement.
///
/// The spatial neighbor set is addressed at the macroblock origin in this decoder's
/// direct-mode path, so it is invariant for all 8x8 representatives within the MB.
pub(crate) fn derive_spatial_direct_base(
    stores: [(&[[i16; 2]], &[i8]); 2],
    mb_idx: usize,
    mb_width: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mctx: MbaffCtx,
) -> DirectMvResult {
    let mut ref_idx = [-1i8; 2];
    let mut mv = [[0i16; 2]; 2];
    let mut pred_flag = [false; 2];

    // For each list, find min-positive ref_idx from neighbors and derive MV
    for list in 0..2 {
        let (mv_s, ref_s) = stores[list];

        let a = get_mv_neighbor_left_mbaff(
            mv_s,
            ref_s,
            mb_idx,
            mb_width,
            0,
            0,
            mb_slice_id,
            cur_slice_id,
            mctx.mbaff,
            mctx.mb_field_decoding,
        );
        let b = get_mv_neighbor_above_mbaff(
            mv_s,
            ref_s,
            mb_idx,
            mb_width,
            0,
            0,
            mb_slice_id,
            cur_slice_id,
            mctx.mbaff,
            mctx.mb_field_decoding,
        );
        let c = get_mv_neighbor_above_right_mbaff(
            mv_s,
            ref_s,
            mb_idx,
            mb_width,
            0,
            0,
            16,
            mb_slice_id,
            cur_slice_id,
            mctx.mbaff,
            mctx.mb_field_decoding,
        )
        .or_else(|| {
            get_mv_neighbor_above_left_mbaff(
                mv_s,
                ref_s,
                mb_idx,
                mb_width,
                0,
                0,
                mb_slice_id,
                cur_slice_id,
                mctx.mbaff,
                mctx.mb_field_decoding,
            )
        });

        let ref_a = a.map(|(_, r)| r).unwrap_or(-1);
        let ref_b = b.map(|(_, r)| r).unwrap_or(-1);
        let ref_c = c.map(|(_, r)| r).unwrap_or(-1);

        // Min-positive rule: minimum of valid (>= 0) ref indices
        let min_ref = [ref_a, ref_b, ref_c]
            .iter()
            .filter(|&&r| r >= 0)
            .min()
            .copied()
            .unwrap_or(-1);

        ref_idx[list] = min_ref;

        if min_ref >= 0 {
            pred_flag[list] = true;

            mv[list] = median_prediction(a, b, c, min_ref);
        }
    }

    // If both refs invalid, default to ref_idx=0 for both lists (bi-prediction)
    if ref_idx[0] < 0 && ref_idx[1] < 0 {
        ref_idx = [0, 0];
        pred_flag = [true, true];
        mv = [[0, 0], [0, 0]];
    }

    (
        mv[0],
        mv[1],
        ref_idx[0],
        ref_idx[1],
        pred_flag[0],
        pred_flag[1],
    )
}

/// Apply spatial direct colocated zero-MV refinement to an already-derived base result.
///
/// Only the colocated block lookup depends on `col_blk`; the spatial median/ref result
/// is unchanged across 8x8 representatives within the same macroblock.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_spatial_direct_col_zero(
    base: DirectMvResult,
    col_pic: Option<&DecodedPicture>,
    mb_idx: usize,
    col_blk: usize,
    direct_8x8_inference_flag: bool,
    mctx: MbaffCtx,
    cur_poc: i32,
    cur_bottom: bool,
) -> DirectMvResult {
    let (mut mv_l0, mut mv_l1, ref_idx_l0, ref_idx_l1, pred_l0, pred_l1) = base;

    // Co-located zero-MV refinement (spec 8.4.1.2.2):
    // Derive mvCol/refIdxCol from the co-located partition in ColPic (= RefPicList1[0]):
    //   - If co-located PredFlagL0 = 1: use L0 MV/ref
    //   - If co-located PredFlagL0 = 0 (L1-only, e.g. B_L1_16x16): use L1 MV/ref
    // Then colZeroFlag = 1 if refIdxCol maps to the same picture as
    // RefPicList0[0] and |mvCol| <= 1 in both components.
    // When colZeroFlag is set, zero out spatial MVs for lists where ref_idx == 0.
    // When direct_8x8_inference_flag is set, use the representative 4x4 block
    // per 8x8 group (same mapping as temporal direct).
    if let Some(col_pic) = col_pic {
        let (col, col_pos, _) = locate_colocated(
            col_pic,
            mb_idx,
            col_blk,
            direct_8x8_inference_flag,
            mctx,
            cur_poc,
            cur_bottom,
        );
        // Co-located motion data is only final once the whole picture is.
        let col_motion = col.motion();
        if col_pos < col_motion.ref_idx_l0.len() && !col.is_intra {
            let col_ref_l0 = col_motion.ref_idx_l0[col_pos];
            // Determine which co-located MV to use for the zero check:
            // If co-located has L0 prediction (ref_idx_l0 >= 0): use L0 MV/ref
            // If co-located is L1-only (ref_idx_l0 < 0): use L1 MV/ref per spec
            let col_zero = if col_ref_l0 == 0 {
                let col_mv = if col_pos < col_motion.mv_l0.len() {
                    col_motion.mv_l0[col_pos]
                } else {
                    [0, 0]
                };
                col_mv[0].abs() <= 1 && col_mv[1].abs() <= 1
            } else if col_ref_l0 < 0
                && col_pos < col_motion.ref_idx_l1.len()
                && col_motion.ref_idx_l1[col_pos] == 0
            {
                let col_mv_l1 = if col_pos < col_motion.mv_l1.len() {
                    col_motion.mv_l1[col_pos]
                } else {
                    [0, 0]
                };
                col_mv_l1[0].abs() <= 1 && col_mv_l1[1].abs() <= 1
            } else {
                false
            };

            if col_zero {
                if ref_idx_l0 == 0 {
                    mv_l0 = [0, 0];
                }
                if ref_idx_l1 == 0 {
                    mv_l1 = [0, 0];
                }
            }
        }
    }

    (mv_l0, mv_l1, ref_idx_l0, ref_idx_l1, pred_l0, pred_l1)
}

/// Derive temporal direct mode MVs for 4x4 block `blk` of `mb_idx` (spec
/// 8.4.1.2.3): the co-located block's motion, L0 or else L1, scaled by POC
/// distance. `current_poc` is the picture's POC and field POCs; `col_pic` is
/// RefPicList1[0].
///
/// In an MBAFF field MB the reference indices address fields and the
/// distances use field POCs: the MB's own parity, the same-parity field of
/// `col_pic`, and the referenced field. When the co-located MB is coded the
/// other way (frame vs field) its vertical MV is doubled (field to frame) or
/// halved, and a frame reference maps to the same-parity field.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub(crate) fn derive_temporal_direct_blk(
    col_pic: &DecodedPicture,
    ref_pic_list_l0: &[Arc<DecodedPicture>],
    long_term_l0: &[bool],
    (current_poc, current_field_poc): (i32, [i32; 2]),
    mb_idx: usize,
    blk: usize,
    direct_8x8_inference_flag: bool,
    mctx: MbaffCtx,
    cur_bottom: bool,
    forbidden: &mut Option<&'static str>,
) -> ([i16; 2], [i16; 2], i8, i8, bool, bool) {
    const INTRA: ([i16; 2], [i16; 2], i8, i8, bool, bool) = ([0, 0], [0, 0], 0, 0, true, true);
    let (col, col_pos, kind) = locate_colocated(
        col_pic,
        mb_idx,
        blk,
        direct_8x8_inference_flag,
        mctx,
        current_poc,
        cur_bottom,
    );
    let col_motion = col.motion();
    if col.is_intra || col_pos >= col_motion.ref_idx_l0.len() {
        return INTRA;
    }
    // mvCol/refIdxCol: L0 motion, or L1 when the co-located block has no L0
    let (col_mv, col_ref, col_ref_poc) = if col_motion.ref_idx_l0[col_pos] >= 0 {
        (
            col_motion.mv_l0[col_pos],
            col_motion.ref_idx_l0[col_pos],
            col_motion.ref_poc_l0[col_pos],
        )
    } else if col_motion.ref_idx_l1.get(col_pos).is_some_and(|&r| r >= 0) {
        (
            col_motion.mv_l1[col_pos],
            col_motion.ref_idx_l1[col_pos],
            col_motion.ref_poc_l1.get(col_pos).copied().unwrap_or(-1),
        )
    } else {
        return INTRA;
    };

    // The current L0 entry of the picture the co-located block referenced;
    // a field picture's references are keyed by POC and parity
    let col_is_field = col.structure != PictureStructure::Frame;
    let frame_idx = ref_pic_list_l0.iter().position(|p| {
        if col_is_field {
            field_ref_key(p) == col_ref_poc
        } else {
            p.pic_order_cnt == col_ref_poc
        }
    });
    // The standard requires that it is there
    let mut found = |entry: Option<usize>| {
        if entry.is_none() {
            forbidden.get_or_insert("direct prediction from a picture that is not in the list");
        }
        entry.unwrap_or(0)
    };
    let (cur_field, col_field) = match kind {
        ColKind::MbaffFieldFromField | ColKind::FieldFromMbaffField => (true, true),
        ColKind::FrameFromField => (false, true),
        ColKind::FieldFromFrame => (true, false),
        ColKind::Same => (
            mctx.mbaff && mctx.mb_field_decoding[mb_idx / 2],
            mctx.mbaff
                && col_motion
                    .mb_field
                    .get(col_pos / 32)
                    .copied()
                    .unwrap_or(false),
        ),
    };
    let (ref0, poc, poc0, poc1) = if kind == ColKind::FieldFromMbaffField {
        // The co-located MB's field ref_idx names a field of frame entry
        // `col_ref_poc`: same parity as that MB when even, else the other
        let parity = if cur_bottom ^ (col_ref & 1 != 0) {
            PictureStructure::BottomField
        } else {
            PictureStructure::TopField
        };
        let ref0 = found(ref_pic_list_l0.iter().position(|p| {
            p.structure == parity && frame_poc_of(p, ref_pic_list_l0) == col_ref_poc
        }));
        let poc0 = ref_pic_list_l0.get(ref0).map_or(0, |p| p.pic_order_cnt);
        (ref0, current_poc, poc0, col_pic.pic_order_cnt)
    } else if kind == ColKind::MbaffFieldFromField {
        // The referenced field, as a field ref_idx of this MB: frame entry
        // i, same parity first (2 * i) then the other (2 * i + 1)
        let (field_poc, ref_bottom) = (col_ref_poc >> 1, (col_ref_poc & 1) as usize);
        let parity = mb_idx % 2;
        let i = found(
            ref_pic_list_l0
                .iter()
                .position(|p| p.field_poc[ref_bottom] == field_poc),
        );
        let k = 2 * i + (ref_bottom != parity) as usize;
        let poc0 = ref_pic_list_l0
            .get(i)
            .map_or(0, |p| p.field_poc[ref_bottom]);
        (
            k,
            current_field_poc[parity],
            poc0,
            col_pic.field_poc[parity],
        )
    } else if kind == ColKind::FrameFromField {
        // The frame (or field pair) holding the referenced field
        let (field_poc, bottom) = (col_ref_poc >> 1, (col_ref_poc & 1) as usize);
        let ref0 = found(
            ref_pic_list_l0
                .iter()
                .position(|p| p.field_poc[bottom] == field_poc),
        );
        let poc0 = ref_pic_list_l0.get(ref0).map_or(0, |p| p.pic_order_cnt);
        (ref0, current_poc, poc0, col_pic.pic_order_cnt)
    } else if kind == ColKind::FieldFromFrame && !mctx.mbaff {
        // The field of the referenced frame with the current parity
        let frame_num = ref_pic_list_l0
            .iter()
            .find(|p| frame_poc_of(p, ref_pic_list_l0) == col_ref_poc)
            .map(|p| p.frame_num);
        let parity = if cur_bottom {
            PictureStructure::BottomField
        } else {
            PictureStructure::TopField
        };
        let ref0 = found(frame_num.and_then(|f| {
            ref_pic_list_l0
                .iter()
                .position(|p| p.frame_num == f && p.structure == parity)
        }));
        let poc0 = ref_pic_list_l0.get(ref0).map_or(0, |p| p.pic_order_cnt);
        (ref0, current_poc, poc0, col_pic.pic_order_cnt)
    } else if cur_field {
        let parity = mb_idx % 2;
        // A field reference keeps its parity relative to the MB; a frame
        // reference becomes the same-parity field
        let k = 2 * found(frame_idx) + if col_field { (col_ref & 1) as usize } else { 0 };
        let poc0 = ref_pic_list_l0
            .get(k / 2)
            .map_or(0, |p| p.field_poc[parity ^ (k & 1)]);
        (
            k,
            current_field_poc[parity],
            poc0,
            col_pic.field_poc[parity],
        )
    } else {
        let frame_idx = found(frame_idx);
        let poc0 = ref_pic_list_l0
            .get(frame_idx)
            .map_or(0, |p| p.pic_order_cnt);
        (frame_idx, current_poc, poc0, col_pic.pic_order_cnt)
    };

    let list_idx = if mctx.mbaff && cur_field {
        ref0 / 2
    } else {
        ref0
    };
    let long_term = long_term_l0.get(list_idx).copied().unwrap_or(false);
    let mvx = col_mv[0] as i32;
    let mvy = match (cur_field, col_field) {
        (true, false) => col_mv[1] as i32 / 2,
        (false, true) => col_mv[1] as i32 * 2,
        _ => col_mv[1] as i32,
    };
    let (mv_l0, mv_l1) = temporal_direct_vectors([mvx, mvy], long_term, [poc, poc0, poc1]);
    (mv_l0, mv_l1, ref0 as i8, 0, true, true)
}

/// DistScaleFactor, equations (8-197), (8-198), (8-201) and (8-202) of 8.4.1.2.3, from the
/// PicOrderCnt of currPicOrField, pic0 and pic1. `None` if pic0 and pic1 have the same one, for which
/// the standard does not define it. Any `i32` can come in from a damaged stream, and none may make
/// this panic or overflow. `implicit_weight_l0` and `temporal_direct_vectors` share it.
fn dist_scale_factor([current, pic0, pic1]: [i32; 3]) -> Option<i32> {
    // A difference that saturates is far outside of what Clip3 lets through, so this is exact.
    let clipped_diff = |a: i32, b: i32| a.saturating_sub(b).clamp(-128, 127);
    let tb = clipped_diff(current, pic0);
    let td = clipped_diff(pic1, pic0);
    if td == 0 {
        return None;
    }
    // Both divisions round toward zero, the shift toward minus infinity (5.1, 5.4).
    let tx = (16_384 + (td / 2).abs()) / td;
    Some(((tb * tx + 32) >> 6).clamp(-1024, 1023))
}

/// The weight w0C of the L0 sample in implicit weighted prediction (8.4.3, equations (8-280) to
/// (8-283)), from the PicOrderCnt of currPicOrField, pic0 and pic1. The caller takes 64 minus the
/// result for w1C, and does not call this if pic0 or pic1 is a long-term reference.
pub(crate) fn implicit_weight_l0(current: i32, pic0: i32, pic1: i32) -> i32 {
    const EQUAL: i32 = 32;
    let w1 = dist_scale_factor([current, pic0, pic1]).map_or(EQUAL, |factor| factor >> 2);
    // Too far outside of the two pictures to extrapolate; both ends still count.
    if (-64..=128).contains(&w1) {
        64 - w1
    } else {
        EQUAL
    }
}

/// mvL0 and mvL1 of temporal direct prediction (8.4.1.2.3, equations (8-195) to (8-200)).
/// `mv_col` is mvCol after its vertical component was changed for frame and field macroblocks,
/// `long_term` whether refIdxL0 refers to a long-term reference picture, `order_counts` the
/// PicOrderCnt of currPicOrField, pic0 and pic1. A component that does not fit, which only a damaged
/// stream has, keeps its low 16 bits.
fn temporal_direct_vectors(
    mv_col: [i32; 2],
    long_term: bool,
    order_counts: [i32; 3],
) -> ([i16; 2], [i16; 2]) {
    let factor = if long_term {
        None
    } else {
        dist_scale_factor(order_counts)
    };
    let Some(factor) = factor else {
        return (mv_col.map(|v| v as i16), [0; 2]);
    };
    // At most 17 bits times 11 bits: `mv_col` is an i16 or twice one.
    let mv_l0 = mv_col.map(|v| (factor * v + 128) >> 8);
    let mv_l1 = [mv_l0[0] - mv_col[0], mv_l0[1] - mv_col[1]];
    (mv_l0.map(|v| v as i16), mv_l1.map(|v| v as i16))
}

/// The median luma motion vector prediction mvpLX (8.4.1.3.1) for a partition with reference index
/// `ref_idx`, which is not negative. `a`, `b` and `c` are mvLXN and refIdxLXN of the neighbouring
/// partitions A, B and C as 8.4.1.3.2 gives them, with D already in the place of a C that is not
/// available. `None` is a partition that is not available. One that is available but is intra or does
/// not use this list has a negative index.
fn median_prediction(
    a: Option<([i16; 2], i8)>,
    b: Option<([i16; 2], i8)>,
    c: Option<([i16; 2], i8)>,
    ref_idx: i8,
) -> [i16; 2] {
    // 8.4.1.3.2 gives a partition without motion in this list the vector 0 and the index -1.
    let [a_motion, b_motion, c_motion] = [a, b, c].map(|partition| match partition {
        Some((mv, idx)) if idx >= 0 => (mv, idx),
        _ => ([0; 2], -1),
    });
    // Step 1 makes B and C copies of A, and then step 2 can only give A's vector. If A is not
    // available either, that is the median of three zeros.
    if b.is_none() && c.is_none() {
        return a_motion.0;
    }

    let partitions = [a_motion, b_motion, c_motion];
    let mut same_picture = partitions.iter().filter(|(_, idx)| *idx == ref_idx);
    if let (Some((mv, _)), None) = (same_picture.next(), same_picture.next()) {
        return *mv;
    }
    [0, 1].map(|component| {
        let [x, y, z] = partitions.map(|(mv, _)| mv[component] as i32);
        // Equation (5-15); the sum needs more than 16 bits, the result does not.
        (x + y + z - x.min(y.min(z)) - x.max(y.max(z))) as i16
    })
}

/// Identity of a reference field as a field picture's co-located motion
/// records it: POC and parity.
pub(crate) fn field_ref_key(p: &DecodedPicture) -> i32 {
    p.pic_order_cnt
        .wrapping_mul(2)
        .wrapping_add((p.structure == PictureStructure::BottomField) as i32)
}

/// PicOrderCnt of the frame a field reference belongs to: its frame's for a
/// field view, else the smaller POC of it and its pair in `list`.
fn frame_poc_of(p: &DecodedPicture, list: &[Arc<DecodedPicture>]) -> i32 {
    if let Some(ViewSource::FieldOf(frame)) = &p.view_source {
        return frame.pic_order_cnt;
    }
    list.iter()
        .filter(|q| q.frame_num == p.frame_num && q.structure != p.structure)
        .map(|q| q.pic_order_cnt)
        .fold(p.pic_order_cnt, i32::min)
}

/// Motion vector prediction using the median of neighbors A, B, C (spec 8.4.1.3).
/// `part_idx`: partition index (0 for first/only partition).
/// `part_w`, `part_h`: partition dimensions.
/// `ref_idx`: reference index for this partition.
#[allow(clippy::too_many_arguments)]
pub(crate) fn predict_mv(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    part_idx: usize,
    part_w: usize,
    part_h: usize,
    ref_idx: i8,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mctx: MbaffCtx,
) -> (i16, i16) {
    let py_off = if part_h == 8 && part_w == 16 {
        part_idx * 8
    } else {
        0
    };
    let px_off = if part_w == 8 && part_h == 16 {
        part_idx * 8
    } else {
        0
    };

    // A: left neighbor (4x4 block to the left of partition's top-left)
    let a = get_mv_neighbor_left_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py_off,
        px_off,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );

    // B: above neighbor
    let b = get_mv_neighbor_above_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py_off,
        px_off,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    );

    // C: above-right neighbor (or D: above-left if C unavailable)
    let c = get_mv_neighbor_above_right_mbaff(
        mv_store_l0,
        ref_idx_store_l0,
        mb_idx,
        mb_width,
        py_off,
        px_off,
        part_w,
        mb_slice_id,
        cur_slice_id,
        mctx.mbaff,
        mctx.mb_field_decoding,
    )
    .or_else(|| {
        get_mv_neighbor_above_left_mbaff(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            py_off,
            px_off,
            mb_slice_id,
            cur_slice_id,
            mctx.mbaff,
            mctx.mb_field_decoding,
        )
    });

    // Special cases for 16x8 and 8x16 (spec 8.4.1.3.1)
    if part_w == 16 && part_h == 8 {
        if part_idx == 0 {
            if let Some((mv, ri)) = b {
                if ri == ref_idx {
                    return (mv[0], mv[1]);
                }
            }
        } else if let Some((mv, ri)) = a {
            if ri == ref_idx {
                return (mv[0], mv[1]);
            }
        }
    }
    if part_w == 8 && part_h == 16 {
        if part_idx == 0 {
            if let Some((mv, ri)) = a {
                if ri == ref_idx {
                    return (mv[0], mv[1]);
                }
            }
        } else if let Some((mv, ri)) = c {
            if ri == ref_idx {
                return (mv[0], mv[1]);
            }
        }
    }

    let [x, y] = median_prediction(a, b, c, ref_idx);
    (x, y)
}

// ── MBAFF neighbor address helpers (spec 6.4.10-6.4.12) ──────────────────
//
// In MBAFF, MBs are indexed as CurrMbAddr = pair_addr * 2 + {0=top, 1=bottom}.
// Neighbor derivation depends on whether the current and neighbor MB pairs are
// frame-coded or field-coded.

/// MV and reference index of the 4x4 block covering luma location
/// `(xn, yn)` (relative to macroblock `mb_idx`, outside it) in an MBAFF
/// frame, or `None` if unavailable. Neighbour addressing follows spec
/// Table 6-4 (`mbaff_neighbor_loc`); a neighbour coded the other way is
/// scaled per spec 8.4.1.3.1: for a field macroblock next to a frame
/// macroblock the vertical MV is halved and the reference index doubled,
/// and the reverse for a frame macroblock next to a field macroblock.
#[allow(clippy::too_many_arguments)]
#[inline]
fn mbaff_mv_at(
    mv_store: &[[i16; 2]],
    ref_idx_store: &[i8],
    mb_idx: usize,
    mb_width: usize,
    xn: i32,
    yn: i32,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mb_field_decoding: &[bool],
) -> Option<([i16; 2], i8)> {
    let (mb_n, xw, yw) = crate::h264::decode::neighbor::mbaff_neighbor_loc(
        mb_idx,
        mb_width,
        mb_field_decoding,
        xn,
        yn,
        16,
        16,
    )?;
    if mb_slice_id[mb_n] != cur_slice_id {
        return None;
    }
    let blk = OFFSET_TO_BLOCK[yw / 4][xw / 4];
    let mut mv = mv_store[mb_n * 16 + blk];
    let mut ref_idx = ref_idx_store[mb_n * 16 + blk];
    let cur_field = mb_field_decoding[mb_idx / 2];
    let n_field = mb_field_decoding[mb_n / 2];
    if cur_field && !n_field {
        mv[1] /= 2;
        if ref_idx >= 0 {
            ref_idx = ref_idx.saturating_mul(2);
        }
    } else if !cur_field && n_field {
        mv[1] = mv[1].saturating_mul(2);
        if ref_idx >= 0 {
            ref_idx >>= 1;
        }
    }
    Some((mv, ref_idx))
}

/// Get MV/ref of the left neighbor for a partition.
#[allow(clippy::too_many_arguments)]
pub(crate) fn get_mv_neighbor_left_mbaff(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    py_off: usize,
    px_off: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mbaff: bool,
    mb_field_decoding: &[bool],
) -> Option<([i16; 2], i8)> {
    if px_off > 0 {
        // Left is within this MB — unchanged for MBAFF
        let lr = py_off / 4;
        let lc = (px_off - 4) / 4;
        let blk = OFFSET_TO_BLOCK[lr][lc];
        Some((
            mv_store_l0[mb_idx * 16 + blk],
            ref_idx_store_l0[mb_idx * 16 + blk],
        ))
    } else if !mbaff {
        // Non-MBAFF: left is mb_idx - 1
        let mb_col = mb_idx % mb_width;
        if mb_col == 0 {
            return None;
        }
        let left_mb = mb_idx - 1;
        if mb_slice_id[left_mb] != cur_slice_id {
            return None;
        }
        let blk = OFFSET_TO_BLOCK[py_off / 4][3];
        Some((
            mv_store_l0[left_mb * 16 + blk],
            ref_idx_store_l0[left_mb * 16 + blk],
        ))
    } else {
        mbaff_mv_at(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            -1,
            py_off as i32,
            mb_slice_id,
            cur_slice_id,
            mb_field_decoding,
        )
    }
}

/// Get MV/ref of the above neighbor for a partition (MBAFF-aware).
#[allow(clippy::too_many_arguments)]
pub(crate) fn get_mv_neighbor_above_mbaff(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    py_off: usize,
    px_off: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mbaff: bool,
    mb_field_decoding: &[bool],
) -> Option<([i16; 2], i8)> {
    if py_off > 0 {
        // Above is within this MB — unchanged for MBAFF
        let lr = (py_off - 4) / 4;
        let lc = px_off / 4;
        let blk = OFFSET_TO_BLOCK[lr][lc];
        Some((
            mv_store_l0[mb_idx * 16 + blk],
            ref_idx_store_l0[mb_idx * 16 + blk],
        ))
    } else if !mbaff {
        // Non-MBAFF: above is mb_idx - mb_width
        let mb_row = mb_idx / mb_width;
        if mb_row == 0 {
            return None;
        }
        let above_mb = mb_idx - mb_width;
        if mb_slice_id[above_mb] != cur_slice_id {
            return None;
        }
        let blk = OFFSET_TO_BLOCK[3][px_off / 4];
        Some((
            mv_store_l0[above_mb * 16 + blk],
            ref_idx_store_l0[above_mb * 16 + blk],
        ))
    } else {
        mbaff_mv_at(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            px_off as i32,
            -1,
            mb_slice_id,
            cur_slice_id,
            mb_field_decoding,
        )
    }
}

/// Get MV/ref of the above-right neighbor for a partition (MBAFF-aware).
#[allow(clippy::too_many_arguments)]
pub(crate) fn get_mv_neighbor_above_right_mbaff(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    py_off: usize,
    px_off: usize,
    part_w: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mbaff: bool,
    mb_field_decoding: &[bool],
) -> Option<([i16; 2], i8)> {
    let right_col = px_off + part_w;

    if py_off > 0 {
        // Above-right within this MB — unchanged for MBAFF
        if right_col < 16 {
            // Per spec 6.4.11.7: the above-right 4x4 block is not available
            // if it would be in a different 8x8 block that hasn't been decoded.
            // Within P_8x8 / B_8x8, each 8x8 sub-MB is decoded independently.
            // The above-right at (py_off-4, px_off+part_w) is unavailable if
            // it crosses an 8x8 column boundary while staying in the same 8x8 row.
            let cur_8x8_col = px_off / 8;
            let tgt_col = right_col;
            let tgt_8x8_col = tgt_col / 8;
            // Also check row: above-right row is py_off-4
            let tgt_8x8_row = (py_off - 4) / 8;
            let cur_8x8_row = py_off / 8;
            let cur_8x8 = cur_8x8_row * 2 + cur_8x8_col;
            let tgt_8x8 = tgt_8x8_row * 2 + tgt_8x8_col;
            // Target must be in an already-decoded 8x8 block (lower index in scan)
            if tgt_8x8 > cur_8x8 {
                return None;
            }
            let lr = (py_off - 4) / 4;
            let lc = right_col / 4;
            let blk = OFFSET_TO_BLOCK[lr][lc];
            Some((
                mv_store_l0[mb_idx * 16 + blk],
                ref_idx_store_l0[mb_idx * 16 + blk],
            ))
        } else {
            None // right edge of MB, above-right is in MB above-right
        }
    } else if !mbaff && mb_idx / mb_width > 0 {
        // Non-MBAFF: above-right in MB above or above-right MB
        if right_col < 16 {
            let above_mb = mb_idx - mb_width;
            if mb_slice_id[above_mb] != cur_slice_id {
                return None;
            }
            let blk = OFFSET_TO_BLOCK[3][right_col / 4];
            Some((
                mv_store_l0[above_mb * 16 + blk],
                ref_idx_store_l0[above_mb * 16 + blk],
            ))
        } else if mb_idx % mb_width + 1 < mb_width {
            let above_right_mb = mb_idx - mb_width + 1;
            if mb_slice_id[above_right_mb] != cur_slice_id {
                return None;
            }
            let blk = OFFSET_TO_BLOCK[3][0];
            Some((
                mv_store_l0[above_right_mb * 16 + blk],
                ref_idx_store_l0[above_right_mb * 16 + blk],
            ))
        } else {
            None
        }
    } else if mbaff {
        // Above-right is the location just right of the partition, one row up
        // (in the above MB, or the above-right pair for the right column).
        mbaff_mv_at(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            right_col as i32,
            -1,
            mb_slice_id,
            cur_slice_id,
            mb_field_decoding,
        )
    } else {
        None
    }
}

/// Get MV/ref of the above-left neighbor for a partition (MBAFF-aware).
#[allow(clippy::too_many_arguments)]
pub(crate) fn get_mv_neighbor_above_left_mbaff(
    mv_store_l0: &[[i16; 2]],
    ref_idx_store_l0: &[i8],
    mb_idx: usize,
    mb_width: usize,
    py_off: usize,
    px_off: usize,
    mb_slice_id: &[u32],
    cur_slice_id: u32,
    mbaff: bool,
    mb_field_decoding: &[bool],
) -> Option<([i16; 2], i8)> {
    if py_off > 0 && px_off > 0 {
        // Within current MB — unchanged for MBAFF
        let blk = OFFSET_TO_BLOCK[(py_off - 4) / 4][(px_off - 4) / 4];
        return Some((
            mv_store_l0[mb_idx * 16 + blk],
            ref_idx_store_l0[mb_idx * 16 + blk],
        ));
    }

    if mbaff {
        return mbaff_mv_at(
            mv_store_l0,
            ref_idx_store_l0,
            mb_idx,
            mb_width,
            px_off as i32 - 1,
            py_off as i32 - 1,
            mb_slice_id,
            cur_slice_id,
            mb_field_decoding,
        );
    }

    // Cross-MB cases (not MBAFF)
    let (mb_col, mb_row) = (mb_idx % mb_width, mb_idx / mb_width);
    let (n_mb, n_blk) = if py_off == 0 && px_off == 0 {
        // Bottom-right block of the above-left MB
        if mb_row == 0 || mb_col == 0 {
            return None;
        }
        (mb_idx - mb_width - 1, OFFSET_TO_BLOCK[3][3])
    } else if py_off == 0 {
        // Above MB, column to the left of px_off
        if mb_row == 0 {
            return None;
        }
        (mb_idx - mb_width, OFFSET_TO_BLOCK[3][(px_off - 4) / 4])
    } else if px_off == 0 {
        // Left MB, row above py_off
        if mb_col == 0 {
            return None;
        }
        (mb_idx - 1, OFFSET_TO_BLOCK[(py_off - 4) / 4][3])
    } else {
        return None;
    };
    if mb_slice_id[n_mb] != cur_slice_id {
        return None;
    }
    Some((
        mv_store_l0[n_mb * 16 + n_blk],
        ref_idx_store_l0[n_mb * 16 + n_blk],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Order counts whose differences reach both ends of every clip, and those of damaged streams.
    const ORDER_COUNTS: [i32; 25] = [
        i32::MIN,
        i32::MIN + 1,
        i32::MIN + 127,
        -65_536,
        -129,
        -128,
        -127,
        -50,
        -3,
        -2,
        -1,
        0,
        1,
        2,
        3,
        7,
        40,
        63,
        126,
        127,
        128,
        32_767,
        i32::MAX - 128,
        i32::MAX - 1,
        i32::MAX,
    ];

    /// Every combination of currPicOrField, pic0 and pic1 from `ORDER_COUNTS`.
    fn for_all_order_counts(mut check: impl FnMut([i32; 3])) {
        for current in ORDER_COUNTS {
            for pic0 in ORDER_COUNTS {
                for pic1 in ORDER_COUNTS {
                    check([current, pic0, pic1]);
                }
            }
        }
    }

    /// Equations (8-197), (8-198), (8-201) and (8-202), in numbers that cannot overflow.
    fn factor_by_the_equations([current, pic0, pic1]: [i32; 3]) -> Option<i64> {
        fn clip3(low: i64, high: i64, v: i64) -> i64 {
            if v < low {
                low
            } else if v > high {
                high
            } else {
                v
            }
        }
        let diff_pic_order_cnt = |a: i32, b: i32| i64::from(a) - i64::from(b);
        if diff_pic_order_cnt(pic1, pic0) == 0 {
            return None;
        }
        let tb = clip3(-128, 127, diff_pic_order_cnt(current, pic0));
        let td = clip3(-128, 127, diff_pic_order_cnt(pic1, pic0));
        let tx = (16_384 + i64::abs(td / 2)) / td;
        Some(clip3(-1024, 1023, (tb * tx + 32) >> 6))
    }

    #[test]
    fn dist_scale_factor_worked_by_hand() {
        for (order_counts, expected) in [
            // tb 2, td 4, tx 4096: 8224 >> 6
            ([2, 0, 4], Some(128)),
            // tb 1, td 3, tx 5461: 5493 >> 6
            ([1, 0, 3], Some(85)),
            // tb 2, td -4, tx -4096: -8160 >> 6 is -127.5, rounded down
            ([6, 4, 0], Some(-128)),
            // tb 127, td -100, tx 16434 / -100 = -164, rounded toward zero: -20796 >> 6
            ([127, 0, -100], Some(-325)),
            // tb 40, td 1, tx 16384: 10240 and -10240 before the clip
            ([40, 0, 1], Some(1023)),
            ([-40, 0, 1], Some(-1024)),
            // Both distances clip to 127 (tx 129), then to -128 (tx -128)
            ([i32::MAX, i32::MIN, i32::MAX], Some(256)),
            ([i32::MIN, i32::MAX, i32::MIN], Some(256)),
            // A distance that wrapped would be -1 and give -256
            ([i32::MAX, i32::MIN, i32::MIN + 1], Some(1023)),
            ([5, 8, 8], None),
            ([i32::MIN, i32::MAX, i32::MAX], None),
        ] {
            assert_eq!(
                dist_scale_factor(order_counts),
                expected,
                "{order_counts:?}"
            );
        }
    }

    #[test]
    fn dist_scale_factor_follows_the_equations() {
        for_all_order_counts(|order_counts| {
            assert_eq!(
                dist_scale_factor(order_counts).map(i64::from),
                factor_by_the_equations(order_counts),
                "{order_counts:?}"
            );
        });
        // All distances that the clips let through
        for tb in -129..=128 {
            for td in -129..=128 {
                assert_eq!(
                    dist_scale_factor([tb, 0, td]).map(i64::from),
                    factor_by_the_equations([tb, 0, td]),
                    "tb {tb}, td {td}"
                );
            }
        }
    }

    #[test]
    fn implicit_weight_worked_by_hand() {
        for ([current, pic0, pic1], expected) in [
            // DistScaleFactor 128, 85 and 171; >> 2 is w1C: 32, 21 and 42
            ([2, 0, 4], 32),
            ([1, 0, 3], 43),
            ([2, 0, 3], 22),
            // 512 >> 2 is 128, the largest that counts; tb 127, td 63 gives 516 >> 2 = 129
            ([4, 0, 2], -64),
            ([127, 0, 63], 32),
            // -256 >> 2 is -64, the smallest that counts; tb 2, td -1 gives -512 >> 2 = -128
            ([1, 0, -1], 128),
            ([2, 0, -1], 32),
            ([9, 4, 4], 32),
            ([i32::MAX, i32::MIN, i32::MAX], 0),
        ] {
            assert_eq!(
                implicit_weight_l0(current, pic0, pic1),
                expected,
                "{current} {pic0} {pic1}"
            );
        }
    }

    #[test]
    fn implicit_weight_follows_the_equations() {
        for_all_order_counts(|order_counts| {
            let expected = match factor_by_the_equations(order_counts) {
                None => 32,
                Some(factor) if (factor >> 2) < -64 || (factor >> 2) > 128 => 32,
                Some(factor) => 64 - (factor >> 2),
            };
            let [current, pic0, pic1] = order_counts;
            assert_eq!(
                i64::from(implicit_weight_l0(current, pic0, pic1)),
                expected,
                "{order_counts:?}"
            );
        });
    }

    #[test]
    fn temporal_direct_vectors_worked_by_hand() {
        // DistScaleFactor 85: (-595 + 128) >> 8 and (765 + 128) >> 8
        assert_eq!(
            temporal_direct_vectors([-7, 9], false, [1, 0, 3]),
            ([-2, 3], [5, -6])
        );
        // A long-term reference, and equal order counts: (8-195), (8-196)
        assert_eq!(
            temporal_direct_vectors([-7, 9], true, [1, 0, 3]),
            ([-7, 9], [0, 0])
        );
        assert_eq!(
            temporal_direct_vectors([-7, 9], false, [1, 3, 3]),
            ([-7, 9], [0, 0])
        );
        // DistScaleFactor 1023: 261880 and 196346 without the cut to 16 bits
        assert_eq!(
            temporal_direct_vectors([0, 65_534], false, [40, 0, 1]),
            ([0, -264], [0, -262])
        );
        assert_eq!(
            temporal_direct_vectors([0, 65_534], true, [40, 0, 1]),
            ([0, -2], [0, 0])
        );
    }

    #[test]
    fn temporal_direct_vectors_follow_the_equations() {
        // A frame macroblock doubles the vertical component of a field's vector
        for mv_col in [
            [0, -65_536],
            [-32_768, 65_534],
            [32_767, -32_768],
            [-1, 1],
            [300, -301],
        ] {
            for_all_order_counts(|order_counts| {
                for long_term in [false, true] {
                    let mut expected = ([0; 2], [0; 2]);
                    for i in 0..2 {
                        let col = i64::from(mv_col[i]);
                        let (mv_l0, mv_l1) = match factor_by_the_equations(order_counts) {
                            Some(factor) if !long_term => {
                                let mv_l0 = (factor * col + 128) >> 8;
                                (mv_l0, mv_l0 - col)
                            }
                            _ => (col, 0),
                        };
                        expected.0[i] = mv_l0 as i16;
                        expected.1[i] = mv_l1 as i16;
                    }
                    assert_eq!(
                        temporal_direct_vectors(mv_col, long_term, order_counts),
                        expected,
                        "{mv_col:?} {long_term} {order_counts:?}"
                    );
                }
            });
        }
    }

    #[test]
    fn median_prediction_uses_a_alone() {
        let a = Some(([5, -6], 1));
        // Whatever its index, if B and C are not available
        assert_eq!(median_prediction(a, None, None, 1), [5, -6]);
        assert_eq!(median_prediction(a, None, None, 0), [5, -6]);
        // Available without motion in this list: its vector counts as 0
        assert_eq!(median_prediction(Some(([5, 5], -1)), None, None, 0), [0, 0]);
        assert_eq!(median_prediction(None, None, None, 0), [0, 0]);
        // An intra B is available, so that A is not copied: the median of 5, 0, 0 and of -6, 0, 0
        assert_eq!(median_prediction(a, Some(([0, 0], -1)), None, 0), [0, 0]);
    }

    #[test]
    fn median_prediction_takes_the_only_partition_with_the_same_index() {
        let (a, b, c) = (Some(([1, 10], 0)), Some(([2, 30], 1)), Some(([3, 20], 2)));
        assert_eq!(median_prediction(a, b, c, 0), [1, 10]);
        assert_eq!(median_prediction(a, b, c, 1), [2, 30]);
        assert_eq!(median_prediction(a, b, c, 2), [3, 20]);
        assert_eq!(median_prediction(None, b, None, 1), [2, 30]);
        assert_eq!(median_prediction(None, None, c, 2), [3, 20]);
    }

    #[test]
    fn median_prediction_by_component() {
        let (a, b, c) = (Some(([1, 10], 0)), Some(([2, 30], 0)), Some(([3, 20], 1)));
        // Two with the same index, and none
        assert_eq!(median_prediction(a, b, c, 0), [2, 20]);
        assert_eq!(median_prediction(a, b, c, 5), [2, 20]);
        // One that is not available counts as 0 (4, 0, 9 and -4, 0, -9)
        let (x, y) = (Some(([4, -4], 0)), Some(([9, -9], 0)));
        assert_eq!(median_prediction(x, None, y, 0), [4, -4]);
        // So does the vector of one that does not use the list
        assert_eq!(median_prediction(x, Some(([7, -7], -1)), y, 0), [4, -4]);
        // Any order, and sums of more than 16 bits
        for [p, q, r] in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            let partition = |i: usize| {
                let mv = [[i16::MIN, i16::MIN], [i16::MIN, i16::MAX], [9, i16::MAX]][i];
                Some((mv, 0))
            };
            assert_eq!(
                median_prediction(partition(p), partition(q), partition(r), 0),
                [i16::MIN, i16::MAX]
            );
        }
    }
}
