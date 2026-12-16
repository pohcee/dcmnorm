//! Intra prediction of blocks: the prediction modes (7.3.8.5, 8.4.2, 8.4.3), which neighbouring samples
//! can be used (6.4.1, 8.4.4.2.2), and the steps of 8.4.4.2 in their order. The samples are computed in
//! `intra_pred.rs`.

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::intra_pred::{
    build_reference_samples, filter_reference_samples, predict_angular, predict_dc, predict_planar,
    ReferenceAvailability,
};
use crate::hevc::decode::picture_state::{block_mut, refill, PartMode, PictureState};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::sps::Sps;
use crate::hevc::decode::syntax_elements::{
    intra_chroma_pred_mode, mpm_idx, prev_intra_luma_pred_flag, rem_intra_luma_pred_mode,
};

/// IntraPredModeY and IntraPredModeC of the blocks of the picture. They are
/// needed for the transform units of the same coding unit, and IntraPredModeY for
/// the candidates of later blocks, too (8.4.2).
///
/// Modes are 0 (planar), 1 (DC) and 2 to 34. The tables have an entry for every
/// 4x4 luma block, in rows of `width`, for whole CTBs.
#[derive(Default)]
pub struct IntraModes {
    luma: Vec<u8>,
    chroma: Vec<u8>,
    width: usize,
}

// Names of table 8-1.
const INTRA_PLANAR: u8 = 0;
const INTRA_DC: u8 = 1;
const INTRA_ANGULAR_10: u8 = 10;
const INTRA_ANGULAR_26: u8 = 26;
const INTRA_ANGULAR_34: u8 = 34;

/// Sets the entries of a table by 4x4 blocks, in rows of `width`, that belong to the `size` x `size` luma
/// samples at (`x`, `y`).
fn fill_blocks(table: &mut [u8], width: usize, (x, y): (u32, u32), size: u32, value: u8) {
    let (column, n) = ((x / 4) as usize, (size / 4) as usize);
    for row in table
        .chunks_mut(width.max(1))
        .skip((y / 4) as usize)
        .take(n)
    {
        let end = (column + n).min(row.len());
        if let Some(blocks) = row.get_mut(column..end) {
            blocks.fill(value);
        }
    }
}

impl IntraModes {
    /// For a new picture: INTRA_DC everywhere. `recycled` is that of an earlier
    /// picture, perhaps of another size, whose memory can be used again.
    pub fn new(sps: &Sps, recycled: Option<Self>) -> Self {
        let (luma, chroma) = recycled.map(|old| (old.luma, old.chroma)).unzip();
        let width = (sps.pic_width_in_ctbs_y() * sps.ctb_size_y / 4) as usize;
        let height = (sps.pic_height_in_ctbs_y() * sps.ctb_size_y / 4) as usize;
        Self {
            luma: refill(luma, width * height, INTRA_DC),
            chroma: refill(chroma, width * height, INTRA_DC),
            width,
        }
    }

    /// IntraPredModeY of the block that covers luma sample (`x`, `y`). INTRA_DC
    /// for coding units without one.
    pub fn luma_at(&self, x: u32, y: u32) -> u8 {
        let block = (y / 4) as usize * self.width + (x / 4) as usize;
        self.luma.get(block).copied().unwrap_or(INTRA_DC)
    }

    /// IntraPredModeC of the chroma blocks that cover luma sample (`x`, `y`). With
    /// 4:4:4 and PART_NxN there are four in a coding unit, else one.
    pub fn chroma_at(&self, x: u32, y: u32) -> u8 {
        let block = (y / 4) as usize * self.width + (x / 4) as usize;
        self.chroma.get(block).copied().unwrap_or(INTRA_DC)
    }

    /// The coding unit of `1 << log2_cb_size` samples at (`x_cb`, `y_cb`) has no
    /// modes: it is inter, skipped or PCM, and counts as INTRA_DC for its
    /// neighbours (candIntraPredModeX, 8.4.2).
    pub fn set_none(&mut self, x_cb: u32, y_cb: u32, log2_cb_size: u8) {
        // Nobody asks for the chroma modes of another coding unit.
        fill_blocks(
            &mut self.luma,
            self.width,
            (x_cb, y_cb),
            1 << log2_cb_size,
            INTRA_DC,
        );
    }
}

/// The intra modes of the coding unit at (`x_cb`, `y_cb`): their syntax in
/// `coding_unit( )` from `prev_intra_luma_pred_flag` to `intra_chroma_pred_mode`
/// (7.3.8.5), and the modes that follow from it, which go into
/// `state.intra_modes`.
///
/// 7.3.8.5, 8.4.2 (candModeList) and 8.4.3 (its
/// table of IntraPredModeC). The elements are in `syntax_elements.rs`.
/// - `part_mode` is `Part2Nx2N` or `PartNxN`. All flags of the blocks come before
///   the first `mpm_idx` or `rem_intra_luma_pred_mode`. A block's candidates can be
///   earlier blocks of the same coding unit.
/// - `neighbour_available` says whether a neighbour can be a candidate; the one
///   above must be in the same CTB row, too.
/// - IntraPredModeC is coded four times with 4:4:4 (`state.chroma_array_type` 3) and
///   `PartNxN`, else once; then it depends on the first luma block's mode.
/// - 4:2:2 isn't supported, nor its table of modes.
/// - Any bits give modes from 0 to 34.
pub fn decode_intra_prediction_modes<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    x_cb: u32,
    y_cb: u32,
    log2_cb_size: u8,
    part_mode: PartMode,
) {
    let cb_size = 1u32 << log2_cb_size;
    let (blocks, pb_size) = match part_mode {
        PartMode::PartNxN => (4, cb_size / 2),
        _ => (1, cb_size),
    };
    let position = |i: usize| (x_cb + i as u32 % 2 * pb_size, y_cb + i as u32 / 2 * pb_size);
    let mut from_list = [false; 4];
    for flag in &mut from_list[..blocks] {
        *flag = prev_intra_luma_pred_flag(cabac, contexts);
    }
    for (i, &from_list) in from_list[..blocks].iter().enumerate() {
        let coded = if from_list {
            CodedLumaMode::MpmIdx(mpm_idx(cabac))
        } else {
            CodedLumaMode::Rem(rem_intra_luma_pred_mode(cabac))
        };
        set_luma_mode(state, position(i), pb_size, coded);
    }
    let (chroma_blocks, size) = if state.chroma_array_type == 3 {
        (blocks, pb_size)
    } else {
        (1, cb_size)
    };
    for i in 0..chroma_blocks {
        let coded = intra_chroma_pred_mode(cabac, contexts);
        set_chroma_mode(state, position(i), size, coded);
    }
}

/// How the mode of a luma block is coded.
#[derive(Debug, Clone, Copy)]
enum CodedLumaMode {
    /// `mpm_idx`
    MpmIdx(u32),
    /// `rem_intra_luma_pred_mode`
    Rem(u32),
}

/// Sets IntraPredModeY of the prediction block of `size` samples at (`x`, `y`).
fn set_luma_mode<P: Pixel>(
    state: &mut PictureState<P>,
    (x, y): (u32, u32),
    size: u32,
    coded: CodedLumaMode,
) {
    // candIntraPredModeX, with X for the block to the left and for the one above.
    let candidate = |x_n: i64, y_n: i64| {
        if neighbour_available(state, x, y, x_n, y_n) {
            state.intra_modes.luma_at(x_n as u32, y_n as u32)
        } else {
            INTRA_DC
        }
    };
    let a = candidate(i64::from(x) - 1, i64::from(y));
    // The one above only within the CTB row, so that no line of modes has to be kept.
    let b = if y & ((1 << state.log2_ctb_size) - 1) == 0 {
        INTRA_DC
    } else {
        candidate(i64::from(x), i64::from(y) - 1)
    };
    let mode = luma_mode(candidate_modes(a, b), coded);
    let modes = &mut state.intra_modes;
    fill_blocks(&mut modes.luma, modes.width, (x, y), size, mode);
}

/// candModeList (8.4.2) for the modes to the left and above.
fn candidate_modes(a: u8, b: u8) -> [u8; 3] {
    if a != b {
        let third = [INTRA_PLANAR, INTRA_DC, INTRA_ANGULAR_26]
            .into_iter()
            .find(|mode| ![a, b].contains(mode));
        [a, b, third.unwrap_or(INTRA_ANGULAR_26)]
    } else if a < 2 {
        [INTRA_PLANAR, INTRA_DC, INTRA_ANGULAR_26]
    } else {
        // The directions next to it, around the circle of 2 to 33 (8-25, 8-26).
        [a, 2 + (a + 29) % 32, 2 + (a - 2 + 1) % 32]
    }
}

/// IntraPredModeY (8.4.2).
fn luma_mode(mut candidates: [u8; 3], coded: CodedLumaMode) -> u8 {
    match coded {
        CodedLumaMode::MpmIdx(i) => candidates[i.min(2) as usize],
        CodedLumaMode::Rem(rem) => {
            // `rem` counts the modes that aren't in the list. It has 5 bits.
            candidates.sort_unstable();
            let mut mode = (rem & 31) as u8;
            for candidate in candidates {
                mode += u8::from(mode >= candidate);
            }
            mode
        }
    }
}

/// Sets IntraPredModeC of the chroma blocks that go with the `size` luma samples at (`x`, `y`).
fn set_chroma_mode<P: Pixel>(
    state: &mut PictureState<P>,
    (x, y): (u32, u32),
    size: u32,
    intra_chroma_pred_mode: u32,
) {
    let modes = &mut state.intra_modes;
    let mode = chroma_mode(intra_chroma_pred_mode, modes.luma_at(x, y));
    fill_blocks(&mut modes.chroma, modes.width, (x, y), size, mode);
}

/// IntraPredModeC for 4:2:0 and 4:4:4 (table 8-2).
fn chroma_mode(intra_chroma_pred_mode: u32, luma: u8) -> u8 {
    let mode = match intra_chroma_pred_mode {
        0 => INTRA_PLANAR,
        1 => INTRA_ANGULAR_26,
        2 => INTRA_ANGULAR_10,
        3 => INTRA_DC,
        _ => return luma,
    };
    // The luma mode has a code of its own, so this one is free.
    if mode == luma {
        INTRA_ANGULAR_34
    } else {
        mode
    }
}

/// Whether the luma location `(xn, yn)` to the left of the block at `(x0, y0)` or
/// above it is available (spec 6.4.1), for CABAC contexts and intra modes: it
/// must be inside the picture, and either in the current CTB or in a CTB that
/// belongs to the same slice and the same tile. That the location precedes
/// the block in decoding order within a CTB isn't checked.
#[inline]
pub fn neighbour_available<P: Pixel>(
    state: &PictureState<P>,
    x0: u32,
    y0: u32,
    xn: i64,
    yn: i64,
) -> bool {
    if xn < 0 || yn < 0 || xn >= state.width as i64 || yn >= state.height as i64 {
        return false;
    }
    let log2_ctb = state.log2_ctb_size as u32;
    let (cx, cy) = ((x0 >> log2_ctb) as usize, (y0 >> log2_ctb) as usize);
    let (nx, ny) = (
        (xn as u32 >> log2_ctb) as usize,
        (yn as u32 >> log2_ctb) as usize,
    );
    if (cx, cy) == (nx, ny) {
        return true;
    }
    let ctb_w = state.width_in_ctbs;
    let (cur, nb) = (cy * ctb_w + cx, ny * ctb_w + nx);
    let slice = |rs: usize| state.ctb_slice_addr.get(rs).copied().unwrap_or(-1);
    let tile = |rs: usize| state.ctb_tile_id.get(rs).copied();
    slice(nb) >= 0 && slice(nb) == slice(cur) && tile(nb) == tile(cur)
}

/// Which neighbouring samples of the block of `size` x `size` luma samples at
/// (`x0`, `y0`) are available for intra prediction (8.4.4.2.2, 6.4.1 and
/// 6.5.2, decoding order by MinTbAddrZs).
///
/// - Up and left are the `size` samples beside the block, up right and bottom left
///   the `size` ones behind those. For each group one answer suffices: if
///   the block and its neighbours are in the usual quadtree, the whole group is
///   available or none of it, but for samples outside the picture. Those
///   `build_reference_samples` leaves out, as long as the first one is inside.
/// - A CTB that isn't decoded has -1 in `state.ctb_slice_addr`. CTBs of another
///   slice or tile aren't available.
/// - Chroma blocks are asked for with the luma area that they cover, 4x4 chroma
///   blocks of 4:2:0 with the 8x8 luma samples of their four luma blocks.
/// - constrained_intra_pred_flag is not for here: the callers leave out
///   the samples of inter blocks one by one.
///
/// Called for every intra block: speed matters.
fn reference_availability<P: Pixel>(
    state: &PictureState<P>,
    x0: u32,
    y0: u32,
    size: u32,
) -> ReferenceAvailability {
    let ctb_size = 1u32 << state.log2_ctb_size;
    // Position in the CTB.
    let (u, v) = (x0 & (ctb_size - 1), y0 & (ctb_size - 1));
    let width_in_ctbs = state.width_in_ctbs;
    let current =
        (y0 >> state.log2_ctb_size) as usize * width_in_ctbs + (x0 >> state.log2_ctb_size) as usize;
    // Another CTB, `back` before this one in raster order. It must be inside the picture.
    let ctb = |back: usize| {
        let other = current - back;
        state.ctb_slice_addr[other] == state.ctb_slice_addr[current]
            && state.ctb_tile_id[other] == state.ctb_tile_id[current]
    };
    // Only neighbours in the CTBs to the left and above can be outside of this one and decoded. The others
    // are: all of them, if in the same slice and tile.
    let left = u > 0 || x0 > 0 && ctb(1);
    let up = v > 0 || y0 > 0 && ctb(width_in_ctbs);
    let up_left = match (u > 0, v > 0) {
        (true, true) => true,
        (false, true) => left,
        (true, false) => up,
        (false, false) => x0 > 0 && y0 > 0 && ctb(width_in_ctbs + 1),
    };
    let up_right = if x0 + size >= state.width {
        false
    } else if v > 0 {
        u + size < ctb_size && precedes((u + size, v - 1), (u, v))
    } else if u + size < ctb_size {
        up
    } else {
        y0 > 0 && ctb(width_in_ctbs - 1)
    };
    let bottom_left = if y0 + size >= state.height || v + size >= ctb_size {
        false
    } else if u > 0 {
        precedes((u - 1, v + size), (u, v))
    } else {
        left
    };
    ReferenceAvailability {
        up_left,
        up,
        up_right,
        left,
        bottom_left,
    }
}

/// Whether the block with sample `a` comes before the one with `b` in z-scan order within a CTB
/// (MinTbAddrZs, 6.5.2). That address has the bits of y and x in turn, y first, so the highest bit in which
/// the two positions differ decides.
#[inline]
fn precedes(a: (u32, u32), b: (u32, u32)) -> bool {
    let (dx, dy) = (a.0 ^ b.0, a.1 ^ b.1);
    let y_decides = dy.leading_zeros() <= dx.leading_zeros();
    if y_decides {
        a.1 < b.1
    } else {
        a.0 < b.0
    }
}

/// Per-sample "from an intra block" flags for constrained intra prediction
/// (spec 8.4.4.2.2): with constrained_intra_pred_flag, a reference sample in
/// a non-intra CU is unavailable. Returns `(top, left)` in the layout of
/// `build_reference_samples` (index 0 is the corner, then the top row
/// rightwards / the left column downwards, 2 * size samples each). `x0`,
/// `y0` are plane sample coordinates; `(sw, sh)` map them to luma.
fn cip_masks<P: Pixel>(
    state: &PictureState<P>,
    x0: usize,
    y0: usize,
    size: usize,
    (sw, sh): (u32, u32),
) -> (Vec<bool>, Vec<bool>) {
    let intra_at = |x: isize, y: isize| -> bool {
        if x < 0 || y < 0 {
            return false;
        }
        let (lx, ly) = ((x as usize) << sw, (y as usize) << sh);
        let motion = state.motion.at(lx as u32, ly as u32);
        motion.is_some_and(|motion| !motion.is_inter())
    };
    let (x0, y0) = (x0 as isize, y0 as isize);
    let corner = intra_at(x0 - 1, y0 - 1);
    let mut top = vec![corner; 2 * size + 1];
    let mut left = vec![corner; 2 * size + 1];
    for i in 0..2 * size {
        top[1 + i] = intra_at(x0 + i as isize, y0 - 1);
        left[1 + i] = intra_at(x0 - 1, y0 + i as isize);
    }
    (top, left)
}

/// Predict the luma block of `1 << log2_size` samples a side at `(x0, y0)`, into
/// the luma plane.
#[allow(clippy::too_many_arguments)]
pub fn predict_intra_luma<P: Pixel>(
    state: &mut PictureState<P>,
    sps: &Sps,
    x0: u32,
    y0: u32,
    log2_size: u8,
    mode: u8,
    constrained_intra_pred_flag: bool,
    cu_transquant_bypass: bool,
) -> Result<(), DecodeError> {
    let size = 1usize << log2_size;
    let pic_w = state.width as usize;
    let pic_h = state.height as usize;
    let avail = reference_availability(state, x0, y0, size as u32);
    // disableIntraBoundaryFilter (spec 8.4.4.2.6): the DC and horizontal /
    // vertical edge filters are off for lossless CUs using implicit RDPCM.
    let edge_filters = !(sps.range.implicit_rdpcm_enabled_flag && cu_transquant_bypass);
    let cip = constrained_intra_pred_flag
        .then(|| cip_masks(state, x0 as usize, y0 as usize, size, (0, 0)));
    let (mut top, mut left) = build_reference_samples(
        &state.y_plane,
        state.y_stride,
        pic_w,
        pic_h,
        x0 as usize,
        y0 as usize,
        log2_size,
        state.bit_depth,
        avail,
        cip.as_ref().map(|(t, l)| (t.as_slice(), l.as_slice())),
    );

    // Reference sample filtering (spec 8.4.4.2.3), also for the planar mode.
    // The function checks size and direction.
    if mode != 1 && !sps.range.intra_smoothing_disabled_flag {
        filter_reference_samples(
            &mut top,
            &mut left,
            log2_size,
            mode,
            sps.strong_intra_smoothing_enabled_flag,
            0, // c_idx = 0 (luma)
            sps.chroma_format_idc,
            state.bit_depth,
        );
    }

    let dst_stride = state.y_stride;
    let dst_offset = (y0 as usize) * dst_stride + (x0 as usize);
    let bit_depth = state.bit_depth;
    let dst = block_mut(&mut state.y_plane, dst_offset, dst_stride, (size, size));
    match mode {
        0 => predict_planar(dst, dst_stride, &top, &left, log2_size, bit_depth),
        1 => predict_dc(
            dst,
            dst_stride,
            &top,
            &left,
            log2_size,
            edge_filters,
            bit_depth,
        ),
        2..=34 => predict_angular(
            dst,
            dst_stride,
            &top,
            &left,
            log2_size,
            mode,
            edge_filters,
            bit_depth,
        ),
        _ => {
            return Err(DecodeError::InvalidSyntax("invalid intra prediction mode"));
        }
    }
    Ok(())
}

/// Predict the Cb and the Cr block of `1 << log2_size` chroma samples a side
/// at the **luma** position `(x0_luma, y0_luma)`, into their planes.
pub fn predict_intra_chroma<P: Pixel>(
    state: &mut PictureState<P>,
    sps: &Sps,
    x0_luma: u32,
    y0_luma: u32,
    log2_size: u8,
    mode: u8,
    constrained_intra_pred_flag: bool,
) -> Result<(), DecodeError> {
    let size = 1usize << log2_size;
    let pic_w_c = (state.width >> state.chroma_shift_w) as usize;
    let pic_h_c = (state.height >> state.chroma_shift_h) as usize;
    let x_c = (x0_luma >> state.chroma_shift_w) as usize;
    let y_c = (y0_luma >> state.chroma_shift_h) as usize;
    let avail = reference_availability(
        state,
        x0_luma,
        y0_luma,
        // Availability is computed in luma coordinates; a `size`-wide chroma
        // block spans `size << SubWidthC-shift` luma samples (equal in both
        // dimensions for 4:2:0 and 4:4:4).
        (size as u32) << state.chroma_shift_w,
    );
    let dst_stride = state.uv_stride;
    let cip = constrained_intra_pred_flag.then(|| {
        cip_masks(
            state,
            x_c,
            y_c,
            size,
            (state.chroma_shift_w, state.chroma_shift_h),
        )
    });

    for plane_idx in 0..2 {
        let c_idx = (plane_idx + 1) as u8; // 1 = Cb, 2 = Cr
        let (mut top, mut left) = {
            let src_plane = if plane_idx == 0 {
                &state.u_plane
            } else {
                &state.v_plane
            };
            build_reference_samples(
                src_plane,
                state.uv_stride,
                pic_w_c,
                pic_h_c,
                x_c,
                y_c,
                log2_size,
                state.bit_depth_c,
                avail,
                cip.as_ref().map(|(t, l)| (t.as_slice(), l.as_slice())),
            )
        };

        // Reference sample filtering: for 4:4:4 chroma like luma, also for the
        // planar mode, and not at all for other formats. The function checks
        // format, size and direction.
        if mode != 1 && !sps.range.intra_smoothing_disabled_flag {
            filter_reference_samples(
                &mut top,
                &mut left,
                log2_size,
                mode,
                sps.strong_intra_smoothing_enabled_flag,
                c_idx,
                sps.chroma_format_idc,
                state.bit_depth_c,
            );
        }

        let bit_depth_c = state.bit_depth_c;
        let plane = if plane_idx == 0 {
            &mut state.u_plane
        } else {
            &mut state.v_plane
        };
        let dst_offset = y_c * dst_stride + x_c;
        let dst = block_mut(plane, dst_offset, dst_stride, (size, size));
        match mode {
            0 => predict_planar(dst, dst_stride, &top, &left, log2_size, bit_depth_c),
            1 => predict_dc(dst, dst_stride, &top, &left, log2_size, false, bit_depth_c),
            2..=34 => predict_angular(
                dst,
                dst_stride,
                &top,
                &left,
                log2_size,
                mode,
                false,
                bit_depth_c,
            ),
            _ => {
                return Err(DecodeError::InvalidSyntax("invalid intra prediction mode"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::slice::SliceType;
    use crate::hevc::decode::test_support::{self, Layout, Random};

    /// candModeList and what follows from it, for all neighbours and codes, as 8.4.2 has it.
    #[test]
    fn luma_modes_follow_the_standard() {
        for a in 0..35u8 {
            for b in 0..35u8 {
                let (cand_a, cand_b) = (i32::from(a), i32::from(b));
                let mut list = [0; 3];
                if cand_a == cand_b {
                    if cand_a < 2 {
                        list = [0, 1, 26];
                    } else {
                        list[0] = cand_a;
                        list[1] = 2 + ((cand_a + 29) % 32);
                        list[2] = 2 + ((cand_a - 2 + 1) % 32);
                    }
                } else {
                    list[0] = cand_a;
                    list[1] = cand_b;
                    list[2] = if list[0] != 0 && list[1] != 0 {
                        0
                    } else if list[0] != 1 && list[1] != 1 {
                        1
                    } else {
                        26
                    };
                }
                let candidates = candidate_modes(a, b);
                assert_eq!(candidates.map(i32::from), list, "{a} {b}");
                for i in 0..3 {
                    let mode = luma_mode(candidates, CodedLumaMode::MpmIdx(i));
                    assert_eq!(i32::from(mode), list[i as usize]);
                }
                if list[0] > list[1] {
                    list.swap(0, 1);
                }
                if list[0] > list[2] {
                    list.swap(0, 2);
                }
                if list[1] > list[2] {
                    list.swap(1, 2);
                }
                for rem in 0..32 {
                    let mut expected = rem;
                    for cand in list {
                        if expected >= cand {
                            expected += 1;
                        }
                    }
                    let mode = luma_mode(candidates, CodedLumaMode::Rem(rem as u32));
                    assert_eq!(i32::from(mode), expected);
                    assert!(expected <= 34 && !list.contains(&expected));
                }
            }
        }
    }

    /// Tables 8-2 and 8-3, as far as they are for 4:2:0 and 4:4:4.
    #[test]
    fn chroma_modes() {
        for luma in 0..35 {
            let expected = [0, 26, 10, 1, 255].map(|mode| match mode {
                255 => luma,
                _ if mode == luma => 34,
                _ => mode,
            });
            for (i, mode) in expected.into_iter().enumerate() {
                assert_eq!(chroma_mode(i as u32, luma), mode);
            }
        }
    }

    /// Which neighbours count: none above the CTB row, in another slice or without a mode.
    #[test]
    fn mode_candidates_of_a_block() {
        let sps = test_support::sps(32, 32, 4);
        let mut state = test_support::picture::<u8>(&sps);
        let code = CodedLumaMode::MpmIdx;
        // Nothing but planar, DC and 26 at first. The second takes 26 for another list.
        set_luma_mode(&mut state, (0, 0), 8, code(2));
        assert_eq!(state.intra_modes.luma_at(7, 7), 26);
        // A 26, B above the picture: DC.
        set_luma_mode(&mut state, (8, 0), 8, code(0));
        assert_eq!(state.intra_modes.luma_at(8, 0), 26);
        // An NxN coding unit: A beyond the picture, B 26, then A 26 and B 26.
        set_luma_mode(&mut state, (0, 8), 4, code(1));
        assert_eq!(state.intra_modes.luma_at(3, 11), 26);
        set_luma_mode(&mut state, (4, 8), 4, code(1));
        assert_eq!(state.intra_modes.luma_at(4, 8), 2 + (26 + 29) % 32);
        // The CTB below: what is above doesn't count, though it is available.
        set_luma_mode(&mut state, (0, 16), 8, code(0));
        assert_eq!(state.intra_modes.luma_at(0, 16), 0);
        // The CTB to the right: A counts, unless it is in another slice.
        set_luma_mode(&mut state, (16, 0), 8, code(0));
        assert_eq!(state.intra_modes.luma_at(16, 0), 26);
        state.ctb_slice_addr[1] = 1;
        set_luma_mode(&mut state, (16, 0), 8, code(0));
        assert_eq!(state.intra_modes.luma_at(16, 0), 0);
        // A unit without modes.
        state.intra_modes.set_none(0, 0, 3);
        assert_eq!(state.intra_modes.luma_at(0, 0), 1);
        assert_eq!(state.intra_modes.luma_at(8, 0), 26);
        set_luma_mode(&mut state, (8, 0), 8, code(0));
        assert_eq!(state.intra_modes.luma_at(8, 0), 0);

        // One chroma mode for the unit of 4:2:0, from the first luma block.
        set_chroma_mode(&mut state, (0, 8), 8, 1);
        assert_eq!(state.intra_modes.chroma_at(0, 8), 34);
        assert_eq!(state.intra_modes.chroma_at(7, 15), 34);
        set_chroma_mode(&mut state, (4, 8), 4, 4);
        assert_eq!(state.intra_modes.chroma_at(4, 8), 2 + (26 + 29) % 32);
        assert_eq!(state.intra_modes.chroma_at(3, 8), 34);

        let modes = IntraModes::new(&test_support::sps(8, 8, 4), Some(state.intra_modes));
        assert_eq!((modes.luma, modes.chroma), (vec![1; 16], vec![1; 16]));
    }

    /// Every block of the quadtree in pictures with slices and tiles that are decoded up to its CTB:
    /// the groups of neighbours against 6.4.1, sample by sample.
    #[test]
    fn availability_follows_the_standard() {
        let mut random = Random::new(3);
        let mut seen = [[0; 2]; 5];
        for round in 0..60 {
            let ctb_log2 = 4 + round % 3;
            let (w, h) = (
                8 * random.between(2, 20) as u32,
                8 * random.between(2, 20) as u32,
            );
            let sps = test_support::sps(w, h, ctb_log2 as u8);
            let layout = Layout::random(&mut random, &sps);
            let mut state = test_support::picture::<u8>(&sps);
            state.ctb_tile_id.clone_from(&layout.tile_id);
            state.ctb_slice_addr.fill(-1);
            for &rs in &layout.order {
                state.ctb_slice_addr[rs as usize] = layout.slice_addr[rs as usize];
                let x_ctb = (rs % sps.pic_width_in_ctbs_y()) << ctb_log2;
                let y_ctb = (rs / sps.pic_width_in_ctbs_y()) << ctb_log2;
                for log2_size in 2..=ctb_log2.min(5) {
                    let size = 1u32 << log2_size;
                    for dy in (0..1 << ctb_log2).step_by(size as usize) {
                        for dx in (0..1 << ctb_log2).step_by(size as usize) {
                            let (x0, y0) = (x_ctb + dx, y_ctb + dy);
                            if x0 + size > w || y0 + size > h {
                                continue;
                            }
                            let avail = reference_availability(&state, x0, y0, size);
                            let (x, y, n) = (x0 as i32, y0 as i32, size as i32);
                            // The first sample of each group, its direction and length.
                            let groups = [
                                (avail.up_left, (x - 1, y - 1), (0, 0)),
                                (avail.up, (x, y - 1), (1, 0)),
                                (avail.up_right, (x + n, y - 1), (1, 0)),
                                (avail.left, (x - 1, y), (0, 1)),
                                (avail.bottom_left, (x - 1, y + n), (0, 1)),
                            ];
                            for (g, (got, first, step)) in groups.into_iter().enumerate() {
                                seen[g][usize::from(got)] += 1;
                                for i in 0..n {
                                    let (xn, yn) = (first.0 + i * step.0, first.1 + i * step.1);
                                    if i > 0 && (xn >= w as i32 || yn >= h as i32) {
                                        break;
                                    }
                                    assert_eq!(
                                        got,
                                        layout.available(x, y, xn, yn),
                                        "round {round}, {x0},{y0}, size {size}, group {g}, {i}"
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(seen.iter().flatten().all(|&n| n > 500), "{seen:?}");
    }

    /// The part of 7.3.8.5 for intra modes, read element by element: all flags come before the first mode.
    #[test]
    fn modes_follow_the_syntax() {
        let mut random = Random::new(4);
        for round in 0..2000 {
            let mut sps = test_support::sps(32, 32, 4);
            sps.chroma_format_idc = [1, 3][round % 2];
            let mut state = test_support::picture::<u8>(&sps);
            let (x0, y0) = (8 * random.below(4), 8 * random.below(4));
            let neighbour = |random: &mut Random| CodedLumaMode::Rem(random.below(32));
            for at in [(0, 0), (8, 0), (0, 8)] {
                set_luma_mode(&mut state, at, 8, neighbour(&mut random));
            }
            let mut expected = test_support::picture::<u8>(&sps);
            for (to, from) in [
                (&mut expected.intra_modes.luma, &state.intra_modes.luma),
                (&mut expected.intra_modes.chroma, &state.intra_modes.chroma),
            ] {
                to.clone_from(from);
            }
            let part_mode = [PartMode::Part2Nx2N, PartMode::PartNxN][random.below(2) as usize];

            let data = test_support::slice_data(&mut random, 32);
            let mut contexts = CabacContexts::init(30, SliceType::I, false);
            let mut plain_contexts = contexts;
            let c = &mut plain_contexts;
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let mut plain = CabacReader::new(&data, 0).unwrap();

            let n_cbs = 8;
            let pb_offset = if part_mode == PartMode::PartNxN {
                n_cbs / 2
            } else {
                n_cbs
            };
            let blocks = || {
                let side = move || (0..n_cbs).step_by(pb_offset as usize);
                side().flat_map(move |j| side().map(move |i| (x0 + i, y0 + j)))
            };
            let flags = blocks().map(|_| prev_intra_luma_pred_flag(&mut plain, c));
            let flags: Vec<bool> = flags.collect();
            for (at, flag) in blocks().zip(flags) {
                let coded = match flag {
                    true => CodedLumaMode::MpmIdx(mpm_idx(&mut plain)),
                    false => CodedLumaMode::Rem(rem_intra_luma_pred_mode(&mut plain)),
                };
                set_luma_mode(&mut expected, at, pb_offset, coded);
            }
            if sps.chroma_format_idc == 3 {
                for at in blocks() {
                    let mode = intra_chroma_pred_mode(&mut plain, c);
                    set_chroma_mode(&mut expected, at, pb_offset, mode);
                }
            } else {
                let mode = intra_chroma_pred_mode(&mut plain, c);
                set_chroma_mode(&mut expected, (x0, y0), n_cbs, mode);
            }

            decode_intra_prediction_modes(
                &mut cabac,
                &mut contexts,
                &mut state,
                x0,
                y0,
                3,
                part_mode,
            );
            let (modes, expected) = (&state.intra_modes, &expected.intra_modes);
            assert_eq!(modes.luma, expected.luma, "round {round}");
            assert_eq!(modes.chroma, expected.chroma, "round {round}");
            let rest = |cabac: &mut CabacReader| cabac.decode_bypass_bits(32);
            assert_eq!(rest(&mut cabac), rest(&mut plain), "round {round}");
        }
    }
}
