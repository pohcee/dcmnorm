//! HEVC sample adaptive offset (spec 8.7.3), the filter after deblocking, and its syntax (7.3.8.3).
//!
//! For every CTB and component one of these holds (SaoTypeIdx, 7.4.9.3):
//!   - **Band offset**: the range of sample values is divided into 32 bands.
//!     Samples in 4 adjacent ones get the offset of their band.
//!   - **Edge offset**: the sample is compared with its two neighbours in one of
//!     4 directions (SaoEoClass). The result, edgeIdx, selects the offset.
//!   - none

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::picture_state::PictureState;
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::slice::SliceHeader;
use crate::hevc::decode::sps::Sps;
use crate::hevc::decode::syntax_elements::{
    sao_band_position, sao_eo_class, sao_merge_flag, sao_offset_abs, sao_offset_sign, sao_type_idx,
};

/// SaoTypeIdx.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SaoType {
    #[default]
    NotApplied,
    Band,
    Edge,
}

/// The SAO parameters of a CTB, for Y, Cb and Cr (7.4.9.3).
#[derive(Debug, Clone, Default)]
pub struct SaoParams {
    /// SaoTypeIdx.
    pub type_idx: [SaoType; 3],
    /// SaoOffsetVal; number 0 is 0.
    pub offset_val: [[i16; 5]; 3],
    /// SaoEoClass, for `SaoType::Edge`.
    pub eo_class: [u8; 3],
    /// sao_band_position, for `SaoType::Band`.
    pub band_position: [u8; 3],
}

/// `sao( rx, ry )` (7.3.8.3, 7.4.9.3), with the elements in
/// `syntax_elements.rs`. The parameters of the CTB at (`rx`, `ry`) go
/// into `state.sao_params`, by raster address.
///
/// - Nothing is in the data if the slice has neither `slice_sao_luma_flag` nor
///   `slice_sao_chroma_flag`; the CTB then keeps its default, no offset.
/// - Merging is possible with the CTB to the left and the one above only if it
///   is in the same slice (`state.ctb_slice_addr`) and the same tile
///   (`state.ctb_tile_id`). All parameters are those of that CTB.
/// - A component whose slice flag is off has no offset.
/// - Cb and Cr share SaoTypeIdx and SaoEoClass, but have their own offsets and
///   band position.
/// - Offsets are scaled by log2OffsetScale (`pps.log2_sao_offset_scale_luma` and
///   `_chroma`). SaoOffsetVal fits in 16 bits for every allowed value.
#[allow(clippy::too_many_arguments)]
pub fn decode_sao<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    sps: &Sps,
    pps: &crate::hevc::decode::pps::Pps,
    sh: &SliceHeader,
    rx: usize,
    ry: usize,
) {
    if !sh.slice_sao_luma_flag && !sh.slice_sao_chroma_flag {
        return;
    }
    let rs = ry * state.width_in_ctbs + rx;
    for from in merge_candidates(state, rx, ry).into_iter().flatten() {
        if sao_merge_flag(cabac, contexts) {
            state.sao_params[rs] = state.sao_params[from].clone();
            return;
        }
    }

    let mut params = SaoParams::default();
    let components = if state.chroma_array_type != 0 { 3 } else { 1 };
    for c_idx in 0..components {
        let (in_slice, bit_depth, log2_offset_scale) = if c_idx == 0 {
            (
                sh.slice_sao_luma_flag,
                sps.bit_depth_luma,
                pps.log2_sao_offset_scale_luma,
            )
        } else {
            (
                sh.slice_sao_chroma_flag,
                sps.bit_depth_chroma,
                pps.log2_sao_offset_scale_chroma,
            )
        };
        if !in_slice {
            continue;
        }
        params.type_idx[c_idx] = if c_idx == 2 {
            params.type_idx[1]
        } else {
            match sao_type_idx(cabac, contexts) {
                0 => SaoType::NotApplied,
                1 => SaoType::Band,
                _ => SaoType::Edge,
            }
        };
        if params.type_idx[c_idx] == SaoType::NotApplied {
            continue;
        }
        let abs = [(); 4].map(|()| sao_offset_abs(cabac, bit_depth));
        let mut negative = [false, false, true, true];
        if params.type_idx[c_idx] == SaoType::Band {
            negative = abs.map(|abs| abs != 0 && sao_offset_sign(cabac));
            params.band_position[c_idx] = (sao_band_position(cabac) & 31) as u8;
        } else if c_idx == 2 {
            params.eo_class[2] = params.eo_class[1];
        } else {
            params.eo_class[c_idx] = (sao_eo_class(cabac) & 3) as u8;
        }
        params.offset_val[c_idx] = offset_values(abs, negative, log2_offset_scale);
    }
    state.sao_params[rs] = params;
}

/// The CTBs, by raster address, that this one can take its parameters from: the one to the left, then the
/// one above. Those of another slice or tile don't count.
fn merge_candidates<P: Pixel>(state: &PictureState<P>, rx: usize, ry: usize) -> [Option<usize>; 2] {
    let rs = ry * state.width_in_ctbs + rx;
    let left = (rx > 0).then(|| rs - 1);
    let up = (ry > 0).then(|| rs - state.width_in_ctbs);
    [left, up].map(|from| {
        from.filter(|&from| {
            state.ctb_slice_addr[from] == state.ctb_slice_addr[rs]
                && state.ctb_tile_id[from] == state.ctb_tile_id[rs]
        })
    })
}

/// SaoOffsetVal (7-72).
fn offset_values(abs: [u32; 4], negative: [bool; 4], log2_offset_scale: u8) -> [i16; 5] {
    let mut values = [0; 5];
    for (value, (abs, negative)) in values[1..].iter_mut().zip(abs.into_iter().zip(negative)) {
        let scaled = (abs << log2_offset_scale) as i16;
        *value = if negative { -scaled } else { scaled };
    }
    values
}

// ---- Filter kernels ----

/// Band offset (8.7.3.2, SaoTypeIdx 1) of the `width` x `height` samples at
/// (`x0`, `y0`), from `src` to the same place in `dst`: bandTable, bandShift and
/// the clipping.
#[allow(clippy::too_many_arguments)]
fn sao_band_filter<P: Pixel>(
    dst: &mut [P],
    src: &[P],
    stride_dst: usize,
    stride_src: usize,
    offset_val: &[i16; 5],
    band_position: u8,
    width: usize,
    height: usize,
    x0: usize,
    y0: usize,
    bit_depth: u8,
) {
    let band_shift = bit_depth - 5;
    let first_band = i16::from(band_position);
    let &[_, band0, band1, band2, band3] = offset_val;
    let max = ((1i32 << bit_depth) - 1) as i16;
    for y in y0..y0 + height {
        let from = &src[y * stride_src + x0..][..width];
        let to = &mut dst[y * stride_dst + x0..][..width];
        // Samples have 12 bits at most. With 16-bit numbers and choices instead of bandTable this is
        // done for many samples at once.
        for (out, sample) in to.iter_mut().zip(from) {
            let sample = sample.to_i32() as i16;
            // Bands go on at 0 behind the last one.
            let band = ((sample >> band_shift) - first_band) & 31;
            let offset = if band == 0 {
                band0
            } else if band == 1 {
                band1
            } else if band == 2 {
                band2
            } else if band == 3 {
                band3
            } else {
                0
            };
            let value = (sample + offset).clamp(0, max);
            *out = P::from_i32_clamped(i32::from(value), bit_depth);
        }
    }
}

/// The offsets of edge offset (8.7.3.2, SaoTypeIdx 2), by the sum of the two
/// Sign( ) terms in the equation of edgeIdx: entry `n` is for the sum `n - 2`
/// and has SaoOffsetVal[ edgeIdx ]. Compute edgeIdx by the standard's equations.
///
/// `offset_val` is SaoOffsetVal; entry 0 is 0. `edge_offset_row` takes the
/// result.
fn edge_offsets_by_sum(offset_val: &[i16; 5]) -> [i32; 5] {
    std::array::from_fn(|edge_idx| {
        // `edge_idx` is that of (8-411). This is (8-412).
        let edge_idx = match edge_idx {
            2 => 0,
            0 | 1 => edge_idx + 1,
            _ => edge_idx,
        };
        i32::from(offset_val[edge_idx])
    })
}

/// Edge offset (8.7.3.2, SaoTypeIdx 2) of the samples of a CTB in one plane.
///
/// - `src` has the deblocked samples and `dst` gets the result, both of them the whole
///   plane with `stride` samples to a row. Only `src` may be read: what `dst` holds of
///   neighbours can be filtered already. Samples that don't change have the same value in
///   `dst` from the start.
/// - `offset_val` is SaoOffsetVal and `eo_class` SaoEoClass, 0 to 3, which gives hPos and
///   vPos (table 8-13).
/// - `(x0, y0)` is the first sample of the CTB in the plane and `(width, height)` its size,
///   less than that of other CTBs at the right and the lower border of the picture. Both
///   are at least 4.
/// - `avail[1 + dy][1 + dx]` says whether samples of the CTB at offset `(dx, dy)` from this
///   one may be used: false outside the picture, and across a slice or tile boundary that
///   must not be filtered across. A sample stays as it is if one of its two neighbours may
///   not be used. That is so for each sample by itself: a neighbour of a corner sample can
///   be in the diagonal CTB, and then that one counts alone.
/// - PCM and lossless blocks don't matter here: `restore_no_filter` sees to them.
/// - Damaged streams: offsets, class and `avail` can come in any combination. Never read
///   outside the plane, and never panic.
///
/// Speed matters. `edge_offset_row` filters a run of samples at once. The parameters and
/// the division into functions are the writer's choice; `sao_ctbs` calls this.
#[allow(clippy::too_many_arguments)]
fn sao_edge_filter<P: Pixel>(
    dst: &mut [P],
    src: &[P],
    stride: usize,
    offset_val: &[i16; 5],
    eo_class: u8,
    (x0, y0): (usize, usize),
    (width, height): (usize, usize),
    avail: &[[bool; 3]; 3],
    bit_depth: u8,
) {
    // hPos[ 0 ] and vPos[ 0 ] (table 8-13). Those of k = 1 are the opposite.
    let (h_pos, v_pos) = match eo_class {
        0 => (-1isize, 0isize),
        1 => (0, -1),
        2 => (-1, -1),
        _ => (1, -1),
    };
    let to_neighbour = v_pos * stride as isize + h_pos;
    let offsets = edge_offsets_by_sum(offset_val);
    // Which row or column of `avail` a neighbour is in: 0 before the CTB, 1 in it, 2 behind it.
    let third = |at: usize, step: isize, size: usize| match at.checked_add_signed(step) {
        None => 0,
        Some(at) if at < size => 1,
        Some(_) => 2,
    };
    for j in 0..height {
        let (row_a, row_b) = (third(j, v_pos, height), third(j, -v_pos, height));
        let both = |i: usize| {
            avail[row_a][third(i, h_pos, width)] && avail[row_b][third(i, -h_pos, width)]
        };
        // Only the first and the last sample of a row can have neighbours to the left or right of
        // the CTB. All between them are like the second.
        let (first, middle, last) = (both(0), both(1), both(width - 1));
        let runs = if middle {
            [usize::from(!first)..width - usize::from(!last), 0..0]
        } else {
            [0..usize::from(first), width - usize::from(last)..width]
        };
        for run in runs {
            if run.is_empty() {
                continue;
            }
            let at = (y0 + j) * stride + x0 + run.start;
            let samples = |step: isize| {
                let start = at.checked_add_signed(step)?;
                src.get(start..start + run.len())
            };
            // Always there if `avail` is right.
            let (Some(a), Some(b)) = (samples(to_neighbour), samples(-to_neighbour)) else {
                continue;
            };
            let (out, cur) = (&mut dst[at..at + run.len()], &src[at..at + run.len()]);
            edge_offset_row(out, cur, a, b, &offsets, bit_depth);
        }
    }
}

/// Edge offset over one run of interior samples: `out[i] = clip(cur[i] +
/// offset)`, the offset chosen by `sign(cur - a) + sign(cur - b)`. Written
/// as comparisons and selects rather than a table lookup so LLVM can
/// vectorise it (SAO edge offset was 9% of decode time as a scalar loop).
#[inline(always)]
fn edge_offset_row<P: Pixel>(
    out: &mut [P],
    cur: &[P],
    a: &[P],
    b: &[P],
    off_by_sum: &[i32; 5],
    bit_depth: u8,
) {
    // Everything fits i16 (samples at most 12-bit, offsets at most 31 << 2),
    // so the loop runs in 16-bit lanes: twice the samples per vector
    // instruction of i32.
    let [o_m2, o_m1, _, o_p1, o_p2] = off_by_sum.map(|o| o as i16);
    let max = ((1i32 << bit_depth) - 1) as i16;
    for (((o, &c), &a), &b) in out.iter_mut().zip(cur).zip(a).zip(b) {
        let v = edge_offset_px(
            c.to_i32() as i16,
            a.to_i32() as i16,
            b.to_i32() as i16,
            [o_m2, o_m1, o_p1, o_p2],
            max,
        );
        *o = P::from_i32_clamped(v as i32, bit_depth);
    }
}

/// One edge-offset sample: `clip(c + offset)`, the offset picked by
/// `sign(c - a) + sign(c - b)` through selects (vectorisable), with
/// `offs = [offset(-2), offset(-1), offset(+1), offset(+2)]`.
#[inline(always)]
fn edge_offset_px(c: i16, a: i16, b: i16, offs: [i16; 4], max: i16) -> i16 {
    let s = (c > a) as i16 - (c < a) as i16 + (c > b) as i16 - (c < b) as i16;
    let off = if s == -2 {
        offs[0]
    } else if s == -1 {
        offs[1]
    } else if s == 1 {
        offs[2]
    } else if s == 2 {
        offs[3]
    } else {
        0
    };
    (c + off).clamp(0, max)
}

/// Check if two adjacent CTBs (by raster address) are separated by a tile
/// boundary that must not be filtered across, or are in different slices
/// with loop filtering across that slice boundary disabled.
/// Returns true if the boundary should be treated as "no filtering across".
#[inline]
fn sao_skip_slice_boundary<P: Pixel>(state: &PictureState<P>, rs_a: usize, rs_b: usize) -> bool {
    if !state.filter_across_tiles && state.ctb_tile_id[rs_a] != state.ctb_tile_id[rs_b] {
        return true; // tile boundary, filtering across tiles disabled
    }
    if state.ctb_slice_addr[rs_a] == state.ctb_slice_addr[rs_b] {
        return false;
    }
    // Across a slice boundary the flag of the slice that is later in
    // decoding order applies (spec 8.7.3.2).
    let later = if state.ctb_addr_ts[rs_a] > state.ctb_addr_ts[rs_b] {
        rs_a
    } else {
        rs_b
    };
    !state.ctb_filter_across_slices[later]
}

/// Apply SAO to the entire reconstructed picture, after deblocking.
/// Per-CTB SAO parameters must already be in `state.sao_params`.
pub fn apply_sao_picture<P: Pixel>(state: &mut PictureState<P>, sps: &Sps) {
    // Each CTB's parameters say whether its slice uses SAO (they stay "not
    // applied" when the slice's flags are off), so no slice header is
    // needed.
    if !sps.sample_adaptive_offset_enabled_flag || !any_sao(state) {
        return;
    }
    let [mut y, mut u, mut v] = state.take_planes();
    // The filter reads deblocked samples only, so it reads a copy.
    let mut snapshot = std::mem::take(&mut state.sao_snapshot);
    for (copy, plane) in snapshot.iter_mut().zip([&y, &u, &v]) {
        copy.clone_from(plane);
    }
    let src = [&snapshot[0][..], &snapshot[1][..], &snapshot[2][..]];
    sao_ctbs(state, sps, src, [&mut y, &mut u, &mut v]);
    state.put_planes([y, u, v]);
    restore_no_filter(state, src);
    state.sao_snapshot = snapshot;
}

/// Whether any CTB of the picture uses SAO.
pub(crate) fn any_sao<P: Pixel>(state: &PictureState<P>) -> bool {
    (0..state.sao_params.len()).any(|i| {
        state.sao_params[i]
            .type_idx
            .iter()
            .any(|&t| t != SaoType::NotApplied)
    })
}

/// SAO of every CTB, writing the three planes and reading their deblocked
/// samples `src`.
fn sao_ctbs<P: Pixel>(
    state: &PictureState<P>,
    sps: &Sps,
    [y_src, u_src, v_src]: [&[P]; 3],
    [y_dst, u_dst, v_dst]: [&mut [P]; 3],
) {
    let pic_w = state.width as usize;
    let pic_h = state.height as usize;
    let pic_w_c = (state.width >> state.chroma_shift_w) as usize;
    let pic_h_c = (state.height >> state.chroma_shift_h) as usize;
    let ctb_size = 1usize << sps.ctb_log2_size_y;
    let pic_w_in_ctbs = pic_w.div_ceil(ctb_size);
    let pic_h_in_ctbs = pic_h.div_ceil(ctb_size);
    for ry in 0..pic_h_in_ctbs {
        for rx in 0..pic_w_in_ctbs {
            let ctb_rs = ry * pic_w_in_ctbs + rx;
            let sao = state.sao_params[ctb_rs].clone();

            // Which of the 8 neighbouring CTBs may supply EO neighbours.
            let mut avail = [[false; 3]; 3];
            for (dy, row) in avail.iter_mut().enumerate() {
                for (dx, ok) in row.iter_mut().enumerate() {
                    let (nx, ny) = ((rx + dx).wrapping_sub(1), (ry + dy).wrapping_sub(1));
                    *ok = nx < pic_w_in_ctbs
                        && ny < pic_h_in_ctbs
                        && (nx == rx && ny == ry
                            || !sao_skip_slice_boundary(state, ctb_rs, ny * pic_w_in_ctbs + nx));
                }
            }

            // Luma
            if sao.type_idx[0] != SaoType::NotApplied {
                let x0 = rx * ctb_size;
                let y0 = ry * ctb_size;
                let w = (x0 + ctb_size).min(pic_w) - x0;
                let h = (y0 + ctb_size).min(pic_h) - y0;
                let bit_depth_y = sps.bit_depth_luma;
                match sao.type_idx[0] {
                    SaoType::Band => sao_band_filter::<P>(
                        y_dst,
                        y_src,
                        state.y_stride,
                        state.y_stride,
                        &sao.offset_val[0],
                        sao.band_position[0],
                        w,
                        h,
                        x0,
                        y0,
                        bit_depth_y,
                    ),
                    SaoType::Edge => sao_edge_filter::<P>(
                        y_dst,
                        y_src,
                        state.y_stride,
                        &sao.offset_val[0],
                        sao.eo_class[0],
                        (x0, y0),
                        (w, h),
                        &avail,
                        bit_depth_y,
                    ),
                    SaoType::NotApplied => {}
                }
            }

            // Chroma: operates on the chroma CTU grid, sized by the chroma
            // subsampling (equal to the luma grid for 4:4:4).
            if state.chroma_array_type != 0 {
                let ctb_c_w = ctb_size >> state.chroma_shift_w;
                let ctb_c_h = ctb_size >> state.chroma_shift_h;
                let x0_c = rx * ctb_c_w;
                let y0_c = ry * ctb_c_h;
                let w_c = (x0_c + ctb_c_w).min(pic_w_c) - x0_c;
                let h_c = (y0_c + ctb_c_h).min(pic_h_c) - y0_c;
                for c_idx in 1..=2 {
                    if sao.type_idx[c_idx] == SaoType::NotApplied {
                        continue;
                    }
                    let (dst_plane, src_plane) = if c_idx == 1 {
                        (&mut *u_dst, u_src)
                    } else {
                        (&mut *v_dst, v_src)
                    };
                    let bit_depth_c = sps.bit_depth_chroma;
                    match sao.type_idx[c_idx] {
                        SaoType::Band => sao_band_filter::<P>(
                            dst_plane,
                            src_plane,
                            state.uv_stride,
                            state.uv_stride,
                            &sao.offset_val[c_idx],
                            sao.band_position[c_idx],
                            w_c,
                            h_c,
                            x0_c,
                            y0_c,
                            bit_depth_c,
                        ),
                        SaoType::Edge => sao_edge_filter::<P>(
                            dst_plane,
                            src_plane,
                            state.uv_stride,
                            &sao.offset_val[c_idx],
                            sao.eo_class[c_idx],
                            (x0_c, y0_c),
                            (w_c, h_c),
                            &avail,
                            bit_depth_c,
                        ),
                        SaoType::NotApplied => {}
                    }
                }
            }
        }
    }
}

/// Samples of lossless or PCM-protected blocks keep their deblocked values
/// (spec 8.7.3): copy them back from the SAO input `src`.
fn restore_no_filter<P: Pixel>(state: &mut PictureState<P>, [y_src, u_src, v_src]: [&[P]; 3]) {
    if state.any_no_filter {
        let (csw, csh) = (state.chroma_shift_w as usize, state.chroma_shift_h as usize);
        let (ys, uvs) = (state.y_stride, state.uv_stride);
        for by in 0..state.no_filter.len() / state.no_filter_width.max(1) {
            for bx in 0..state.no_filter_width {
                if state.no_filter[by * state.no_filter_width + bx] == 0 {
                    continue;
                }
                let (x, y) = (bx * 4, by * 4);
                for r in y..y + 4 {
                    let o = r * ys + x;
                    if o + 4 <= state.y_plane.len() {
                        state.y_plane[o..o + 4].copy_from_slice(&y_src[o..o + 4]);
                    }
                }
                let (cx, cy, cw, ch) = (x >> csw, y >> csh, 4 >> csw, 4 >> csh);
                for r in cy..cy + ch {
                    let o = r * uvs + cx;
                    if o + cw <= state.u_plane.len() {
                        state.u_plane[o..o + cw].copy_from_slice(&u_src[o..o + cw]);
                        state.v_plane[o..o + cw].copy_from_slice(&v_src[o..o + cw]);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::decoder::tests::test_slice_header_for_ref_lists;
    use crate::hevc::decode::slice::tests::minimal_pps;
    use crate::hevc::decode::slice::{RefPicListModification, SliceType};
    use crate::hevc::decode::test_support::{self, planes_of, unfiltered_picture, Random};

    /// SaoOffsetVal (7-72), for edge offset and at the ends of the range with 12 bits.
    #[test]
    fn offsets_from_syntax() {
        let edge = [false, false, true, true];
        assert_eq!(offset_values([1, 2, 3, 4], edge, 0), [0, 1, 2, -3, -4]);
        let signs = [true, false, true, false];
        assert_eq!(
            offset_values([31, 31, 0, 7], signs, 2),
            [0, -124, 124, 0, 28]
        );
    }

    /// edgeIdx (8-411) and (8-412): a local minimum has category 1, a maximum 4.
    #[test]
    fn edge_categories() {
        assert_eq!(
            edge_offsets_by_sum(&[0, 10, 20, 30, 40]),
            [10, 20, 0, 30, 40]
        );
    }

    #[test]
    fn merging_needs_the_same_slice_and_tile() {
        // 3x2 CTBs, the second slice from CTB 2 on.
        let sps = test_support::sps(48, 32, 4);
        let mut state = test_support::picture::<u8>(&sps);
        state.ctb_slice_addr = vec![0, 0, 2, 2, 2, 2];
        assert_eq!(merge_candidates(&state, 0, 0), [None, None]);
        assert_eq!(merge_candidates(&state, 1, 0), [Some(0), None]);
        assert_eq!(merge_candidates(&state, 2, 0), [None, None]);
        assert_eq!(merge_candidates(&state, 0, 1), [None, None]);
        assert_eq!(merge_candidates(&state, 1, 1), [Some(3), None]);
        assert_eq!(merge_candidates(&state, 2, 1), [Some(4), Some(2)]);
        state.ctb_slice_addr.fill(0);
        state.ctb_tile_id = vec![0, 1, 1, 0, 1, 1];
        assert_eq!(merge_candidates(&state, 0, 1), [None, Some(0)]);
        assert_eq!(merge_candidates(&state, 1, 1), [None, Some(1)]);
        assert_eq!(merge_candidates(&state, 2, 1), [Some(4), Some(2)]);
    }

    /// Whole pictures against 8.7.3.2, sample by sample.
    fn check_pictures<P: Pixel>(bit_depth: u8, chroma_format_idc: u32) {
        let mut random = Random::new(u64::from(bit_depth) * 10 + u64::from(chroma_format_idc));
        for round in 0..60 {
            let (sps, layout, mut state) =
                unfiltered_picture::<P>(&mut random, bit_depth, chroma_format_idc);
            let scale = random.below(u32::from(bit_depth).saturating_sub(10) + 1) as u8;
            for params in &mut state.sao_params {
                for c_idx in 0..3 {
                    let types = [SaoType::NotApplied, SaoType::Band, SaoType::Edge];
                    params.type_idx[c_idx] = types[random.below(3) as usize];
                    let most = (1 << (bit_depth.min(10) - 5)) - 1;
                    params.offset_val[c_idx] = offset_values(
                        [0; 4].map(|_| random.below(most + 1)),
                        [0; 4].map(|_| random.flag()),
                        scale,
                    );
                    params.eo_class[c_idx] = random.below(4) as u8;
                    params.band_position[c_idx] = random.below(32) as u8;
                }
            }
            let rec_picture = planes_of(&state);
            let mut sao_picture = rec_picture.clone();
            for (c_idx, rec) in rec_picture.iter().enumerate() {
                let (shift_w, shift_h) = if c_idx == 0 {
                    (0, 0)
                } else {
                    (state.chroma_shift_w, state.chroma_shift_h)
                };
                let ctb = |x: usize, y: usize| {
                    ((y << shift_h) >> state.log2_ctb_size) * state.width_in_ctbs
                        + ((x << shift_w) >> state.log2_ctb_size)
                };
                for y in 0..rec.height {
                    for x in 0..rec.width {
                        let protected =
                            (y << shift_h) / 4 * state.no_filter_width + (x << shift_w) / 4;
                        let params = &state.sao_params[ctb(x, y)];
                        if state.no_filter[protected] == 1
                            || params.type_idx[c_idx] == SaoType::NotApplied
                        {
                            continue;
                        }
                        let sample = rec.at(x, y);
                        let idx = if params.type_idx[c_idx] == SaoType::Edge {
                            let class = usize::from(params.eo_class[c_idx]);
                            let h_pos = [[-1, 0, -1, 1], [1, 0, 1, -1]];
                            let v_pos = [[0, -1, -1, -1], [0, 1, 1, 1]];
                            let mut edge_idx = 2;
                            let mut unavailable = false;
                            for k in 0..2 {
                                let xk = x as i32 + h_pos[k][class];
                                let yk = y as i32 + v_pos[k][class];
                                if xk < 0
                                    || yk < 0
                                    || xk >= rec.width as i32
                                    || yk >= rec.height as i32
                                {
                                    unavailable = true;
                                    continue;
                                }
                                let (curr, other) = (ctb(x, y), ctb(xk as usize, yk as usize));
                                // Of two slices the later one decides.
                                let later = if layout.rs_to_ts[other] < layout.rs_to_ts[curr] {
                                    curr
                                } else {
                                    other
                                };
                                if layout.slice_addr[curr] != layout.slice_addr[other]
                                    && !state.ctb_filter_across_slices[later]
                                    || layout.tile_id[curr] != layout.tile_id[other]
                                        && !state.filter_across_tiles
                                {
                                    unavailable = true;
                                }
                                edge_idx += (sample - rec.at(xk as usize, yk as usize)).signum();
                            }
                            match edge_idx {
                                _ if unavailable => 0,
                                2 => 0,
                                0 | 1 => edge_idx + 1,
                                _ => edge_idx,
                            }
                        } else {
                            let mut band_table = [0; 32];
                            for k in 0..4 {
                                let left_class = usize::from(params.band_position[c_idx]);
                                band_table[(k + left_class) & 31] = k as i32 + 1;
                            }
                            band_table[(sample >> (bit_depth - 5)) as usize]
                        };
                        let offset = i32::from(params.offset_val[c_idx][idx as usize]);
                        let max = (1 << bit_depth) - 1;
                        sao_picture[c_idx].set(x, y, (sample + offset).clamp(0, max));
                    }
                }
            }
            apply_sao_picture(&mut state, &sps);
            for (c_idx, (got, expected)) in planes_of(&state).iter().zip(&sao_picture).enumerate() {
                let what =
                    format!("{bit_depth} bits, format {chroma_format_idc}, {round}, {c_idx}");
                got.assert_same(expected, &what);
            }
        }
    }

    #[test]
    fn sample_adaptive_offset_follows_the_standard() {
        for chroma_format_idc in 1..=3 {
            check_pictures::<u8>(8, chroma_format_idc);
            check_pictures::<u16>(10, chroma_format_idc);
            check_pictures::<u16>(12, chroma_format_idc);
        }
    }

    /// `sao( )` as 7.3.8.3 has it, and SaoOffsetVal of 7.4.9.3, for the second CTB of the second row.
    #[test]
    fn parameters_follow_the_syntax() {
        let mut random = Random::new(5);
        let mut merged = [0; 2];
        for round in 0..4000 {
            let mut sps = test_support::sps(48, 32, 4);
            sps.bit_depth_luma = 8 + 2 * random.below(3) as u8;
            sps.bit_depth_chroma = 8 + 2 * random.below(3) as u8;
            sps.chroma_format_idc = [1, 3][round % 2];
            let mut pps = minimal_pps();
            pps.log2_sao_offset_scale_luma = random.below(3) as u8;
            pps.log2_sao_offset_scale_chroma = random.below(3) as u8;
            let lists = RefPicListModification::default();
            let mut sh = test_slice_header_for_ref_lists(SliceType::I, 0, 0, lists);
            sh.slice_sao_luma_flag = random.flag();
            sh.slice_sao_chroma_flag = random.flag();
            let mut state = test_support::picture::<u16>(&sps);
            // The slice starts at any of the five CTBs up to this one.
            let slice_addr = random.below(5) as i32;
            for (rs, addr) in state.ctb_slice_addr.iter_mut().enumerate() {
                *addr = if rs as i32 >= slice_addr {
                    slice_addr
                } else {
                    0
                };
            }
            if random.below(3) == 0 {
                state.ctb_tile_id = vec![0, 1, 1, 0, 1, 1];
            }
            for (rs, params) in state.sao_params.iter_mut().enumerate() {
                params.band_position = [rs as u8 + 1; 3];
            }

            let data = test_support::slice_data(&mut random, 64);
            let mut contexts = CabacContexts::init(30, SliceType::I, false);
            let mut plain_contexts = contexts;
            let c = &mut plain_contexts;
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let mut plain = CabacReader::new(&data, 0).unwrap();

            let (rx, ry, ctb_addr_in_rs, width) = (1, 1, 4, 3);
            let tile = |rs: usize| state.ctb_tile_id[rs];
            let (mut left, mut up) = (false, false);
            // (SaoTypeIdx, SaoOffsetVal, sao_eo_class, sao_band_position)
            let mut expected = [(0, [0i32; 5], 0, 0); 3];
            if sh.slice_sao_luma_flag || sh.slice_sao_chroma_flag {
                if ctb_addr_in_rs > slice_addr && tile(4) == tile(3) {
                    left = sao_merge_flag(&mut plain, c);
                }
                if !left && ctb_addr_in_rs - width >= slice_addr && tile(4) == tile(1) {
                    up = sao_merge_flag(&mut plain, c);
                }
                if !up && !left {
                    for c_idx in 0..3 {
                        let luma = c_idx == 0;
                        if !(sh.slice_sao_luma_flag && luma || sh.slice_sao_chroma_flag && !luma) {
                            continue;
                        }
                        let mut p = expected[c_idx];
                        p.0 = match c_idx {
                            2 => expected[1].0,
                            _ => sao_type_idx(&mut plain, c),
                        };
                        if p.0 != 0 {
                            let (depth, scale) = match luma {
                                true => (sps.bit_depth_luma, pps.log2_sao_offset_scale_luma),
                                false => (sps.bit_depth_chroma, pps.log2_sao_offset_scale_chroma),
                            };
                            let mut abs = [0; 4];
                            for abs in &mut abs {
                                *abs = sao_offset_abs(&mut plain, depth) as i32;
                            }
                            let mut sign = [0, 0, 1, 1];
                            if p.0 == 1 {
                                for i in 0..4 {
                                    sign[i] = 0;
                                    if abs[i] != 0 {
                                        sign[i] = i32::from(sao_offset_sign(&mut plain));
                                    }
                                }
                                p.3 = sao_band_position(&mut plain);
                            } else {
                                p.2 = match c_idx {
                                    2 => expected[1].2,
                                    _ => sao_eo_class(&mut plain),
                                };
                            }
                            for i in 0..4 {
                                p.1[i + 1] = (1 - 2 * sign[i]) * (abs[i] << scale);
                            }
                        }
                        expected[c_idx] = p;
                    }
                }
            }

            let before = state.sao_params.clone();
            decode_sao(
                &mut cabac,
                &mut contexts,
                &mut state,
                &sps,
                &pps,
                &sh,
                rx,
                ry,
            );
            let rest = |cabac: &mut CabacReader| cabac.decode_bypass_bits(32);
            assert_eq!(rest(&mut cabac), rest(&mut plain), "round {round}");
            let params = &state.sao_params[4];
            if left || up {
                merged[usize::from(up)] += 1;
                let from = if left { 3 } else { 1 };
                assert_eq!(params.band_position, before[from].band_position);
                continue;
            }
            if !sh.slice_sao_luma_flag && !sh.slice_sao_chroma_flag {
                assert_eq!(params.band_position, [5; 3], "left as it was");
                continue;
            }
            for (c_idx, (type_idx, offset_val, eo_class, band_position)) in
                expected.into_iter().enumerate()
            {
                let of_type = [SaoType::NotApplied, SaoType::Band, SaoType::Edge];
                let what = format!("round {round}, component {c_idx}");
                assert_eq!(params.type_idx[c_idx], of_type[type_idx as usize], "{what}");
                assert_eq!(
                    params.offset_val[c_idx].map(i32::from),
                    offset_val,
                    "{what}"
                );
                assert_eq!(u32::from(params.eo_class[c_idx]), eo_class, "{what}");
                assert_eq!(
                    u32::from(params.band_position[c_idx]),
                    band_position,
                    "{what}"
                );
            }
        }
        assert!(merged.iter().all(|&n| n > 200), "{merged:?}");
    }

    /// One CTB of 4x4 whose neighbours may be used except the one above: only the sample that
    /// looks at the diagonal CTB is filtered in the first row.
    #[test]
    fn a_corner_looks_at_the_diagonal_ctb() {
        let stride = 12;
        let mut src = [10u8; 12 * 12];
        src[4 * stride + 4] = 5;
        src[4 * stride + 5] = 5;
        let mut avail = [[true; 3]; 3];
        avail[0][1] = false;
        let mut dst = src;
        let offsets = [0, 3, 2, -2, -3];
        sao_edge_filter(
            &mut dst,
            &src,
            stride,
            &offsets,
            2,
            (4, 4),
            (4, 4),
            &avail,
            8,
        );
        // (4, 4) is less than both of its neighbours, (3, 3) and (5, 5): edgeIdx 1. So is (5, 4), but
        // (4, 3) is in the CTB above. (5, 5) is more than (4, 4) and the same as (6, 6): edgeIdx 3.
        // That goes for (6, 5) as well, with (5, 4).
        let mut expected = src;
        expected[4 * stride + 4] = 8;
        expected[5 * stride + 5] = 8;
        expected[5 * stride + 6] = 8;
        assert_eq!(dst, expected);
    }

    /// 8.7.3.2 for one CTB with every class and any neighbours, also such as can't be.
    fn check_ctbs<P: Pixel + PartialEq + std::fmt::Debug>(bit_depth: u8) {
        let mut random = Random::new(u64::from(bit_depth));
        let max = (1 << bit_depth) - 1;
        for round in 0..3000 {
            let size = |random: &mut Random| 4 * random.between(1, 8) as usize;
            let (w, ctb_h) = (size(&mut random), size(&mut random));
            let x0 = 4 * random.below(3) as usize;
            let y0 = 4 * random.below(3) as usize;
            let stride = x0 + w + 4 * random.below(3) as usize;
            let rows = y0 + ctb_h + 4 * random.below(3) as usize;
            let base = random.between(0, max);
            let src: Vec<P> = (0..stride * rows)
                .map(|_| P::from_i32_clamped(base + random.between(-2, 2), bit_depth))
                .collect();
            let most = ((1 << (bit_depth.min(10) - 5)) - 1) << (bit_depth - 10.min(bit_depth));
            let mut offset_val = [0i16; 5];
            for value in &mut offset_val[1..] {
                *value = random.between(-most, most) as i16;
            }
            let class = round % 4;
            let mut avail = [(); 3].map(|()| [(); 3].map(|()| random.below(4) > 0));
            // Where there is nothing, nothing can be used. If `avail` is wrong about that, it is
            // enough that nothing bad happens.
            let is_right = random.below(4) > 0;
            if is_right {
                for (v, row) in avail.iter_mut().enumerate() {
                    for (h, ok) in row.iter_mut().enumerate() {
                        *ok &= (v > 0 || y0 > 0) && (v < 2 || y0 + ctb_h < rows);
                        *ok &= (h > 0 || x0 > 0) && (h < 2 || x0 + w < stride);
                    }
                }
            }
            let mut dst = src.clone();
            sao_edge_filter(
                &mut dst,
                &src,
                stride,
                &offset_val,
                class as u8,
                (x0, y0),
                (w, ctb_h),
                &avail,
                bit_depth,
            );

            let h_pos = [[-1, 0, -1, 1], [1, 0, 1, -1]];
            let v_pos = [[0, -1, -1, -1], [0, 1, 1, 1]];
            let ctb = |at: i32, size: usize| (at >= 0) as usize + (at >= size as i32) as usize;
            for y in 0..rows {
                for x in 0..stride {
                    let what = format!("round {round}, {x},{y}");
                    let (got, old) = (dst[y * stride + x], src[y * stride + x]);
                    if x < x0 || y < y0 || x >= x0 + w || y >= y0 + ctb_h {
                        assert_eq!(got, old, "{what}, beside the CTB");
                        continue;
                    }
                    if !is_right {
                        continue;
                    }
                    let (mut edge_idx, mut usable) = (2, true);
                    for k in 0..2 {
                        let (dx, dy) = (h_pos[k][class], v_pos[k][class]);
                        let (i, j) = ((x - x0) as i32 + dx, (y - y0) as i32 + dy);
                        if !avail[ctb(j, ctb_h)][ctb(i, w)] {
                            usable = false;
                            continue;
                        }
                        let at = (y as i32 + dy) as usize * stride + (x as i32 + dx) as usize;
                        edge_idx += (old.to_i32() - src[at].to_i32()).signum();
                    }
                    let edge_idx = match edge_idx {
                        _ if !usable => 0,
                        2 => 0,
                        0 | 1 => edge_idx as usize + 1,
                        _ => edge_idx as usize,
                    };
                    let value = old.to_i32() + i32::from(offset_val[edge_idx]);
                    assert_eq!(got.to_i32(), value.clamp(0, max), "{what}");
                }
            }
        }
    }

    #[test]
    fn edge_offset_with_any_neighbours() {
        check_ctbs::<u8>(8);
        check_ctbs::<u16>(10);
        check_ctbs::<u16>(12);
    }
}
