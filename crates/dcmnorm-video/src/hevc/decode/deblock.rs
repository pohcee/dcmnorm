#![allow(clippy::needless_range_loop)]
#![allow(clippy::too_many_arguments)]

//! HEVC deblocking filter (spec 8.7.2).
//!
//! Filters the reconstructed picture in place, all vertical edges before all
//! horizontal ones. `boundary_strength.rs` derived the strengths while the
//! blocks were decoded.

use crate::hevc::decode::picture_state::PictureState;
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::pps::Pps;
use crate::hevc::decode::qp::chroma_qp;

use crate::hevc::decode::sps::Sps;

/// β′ by Q (8.7.2.5.3, table of β′ and tC′).
#[rustfmt::skip]
static BETA_TABLE: [u8; 52] = [
     0,  0,  0,  0,  0,  0,  0,  0,  0,  0,
     0,  0,  0,  0,  0,  0,  6,  7,  8,  9,
    10, 11, 12, 13, 14, 15, 16, 17, 18, 20,
    22, 24, 26, 28, 30, 32, 34, 36, 38, 40,
    42, 44, 46, 48, 50, 52, 54, 56, 58, 60,
    62, 64,
];

const MAX_QP: i32 = 51;

/// Compute β for the given QP and offset, scaled for bit depth.
fn beta_lookup(qp: i32, beta_offset: i32, bit_depth: u8) -> i32 {
    let idx = (qp + beta_offset).clamp(0, MAX_QP) as usize;
    (BETA_TABLE[idx] as i32) << (bit_depth - 8)
}

/// tC′ for `q` (Q of 8.7.2.5.3, 0 to 53) from the table of β′ and tC′ (8-12).
fn tc_prime(q: i32) -> i32 {
    #[rustfmt::skip]
    const TC_TABLE: [u8; 54] = [
         0,  0,  0,  0,  0,  0,  0,  0,  0,  0,
         0,  0,  0,  0,  0,  0,  0,  0,  1,  1,
         1,  1,  1,  1,  1,  1,  1,  2,  2,  2,
         2,  3,  3,  3,  3,  4,  4,  4,  5,  5,
         6,  6,  7,  8,  9, 10, 11, 13, 14, 16,
        18, 20, 22, 24,
    ];
    i32::from(TC_TABLE[q.clamp(0, 53) as usize])
}

/// Compute tc for the given QP, boundary strength, and offset, scaled for bit depth.
fn tc_lookup(qp: i32, bs: i32, tc_offset: i32, bit_depth: u8) -> i32 {
    tc_prime((qp + 2 * (bs - 1) + tc_offset).clamp(0, 53)) << (bit_depth - 8)
}

/// tC for a chroma edge, whose strength is 2 (8.7.2.5.5).
///
/// - `qp_y`: ( QpQ + QpP + 1 ) >> 1. `qp_offset`: cQpPicOffset. QpC for their sum
///   comes from `qp::chroma_qp`. It can be up to 63. Offsets of slices and coding
///   units don't count here.
/// - `tc_offset`: slice_tc_offset_div2 << 1
/// - The result is scaled for `bit_depth`.
fn chroma_tc(
    qp_y: i32,
    qp_offset: i32,
    tc_offset: i32,
    bit_depth: u8,
    chroma_array_type: u32,
) -> i32 {
    let qp_c = chroma_qp(qp_y + qp_offset, chroma_array_type);
    tc_prime(qp_c + 2 + tc_offset) << (bit_depth - 8)
}

// ---- The filters for a segment of 4 lines ----

/// One 4-line luma deblocking segment, tap-major: `seg[t][l]` is tap `t`
/// (0 = p3, 1 = p2, 2 = p1, 3 = p0, 4 = q0, 5 = q1, 6 = q2, 7 = q3) on line
/// `l`. Holding a segment as lanes lets the filters below run all four
/// lines at once, which LLVM vectorises.
type LumaSeg = [[i32; 4]; 8];

/// Load the 8-tap × 4-line segment whose q0 on line 0 is `plane[base]`.
/// `xstride` crosses the edge, `ystride` runs along it. Each contiguous run
/// (a line for a vertical edge, a tap for a horizontal one) is read as one
/// slice, so there is one bounds check per run rather than per sample.
#[inline(always)]
fn load_luma_seg<P: Pixel>(plane: &[P], base: usize, xstride: isize, ystride: isize) -> LumaSeg {
    let mut seg = [[0i32; 4]; 8];
    if xstride == 1 {
        // Vertical edge: each line is 8 contiguous samples p3..q3.
        for l in 0..4 {
            let start = (base as isize + l as isize * ystride - 4) as usize;
            let line = &plane[start..start + 8];
            for t in 0..8 {
                seg[t][l] = line[t].to_i32();
            }
        }
    } else {
        // Horizontal edge (ystride == 1): each tap is 4 contiguous samples.
        for (t, tap) in seg.iter_mut().enumerate() {
            let start = (base as isize + (t as isize - 4) * xstride) as usize;
            for (v, &p) in tap.iter_mut().zip(&plane[start..start + 4]) {
                *v = p.to_i32();
            }
        }
    }
    seg
}

/// Store taps `taps` of `seg` back to the plane (inverse of
/// `load_luma_seg`), clipping to the sample range.
#[inline(always)]
fn store_luma_seg<P: Pixel>(
    plane: &mut [P],
    base: usize,
    xstride: isize,
    ystride: isize,
    seg: &LumaSeg,
    taps: std::ops::Range<usize>,
    bit_depth: u8,
) {
    if xstride == 1 {
        for l in 0..4 {
            let start = (base as isize + l as isize * ystride - 4) as usize;
            let line = &mut plane[start..start + 8];
            for t in taps.clone() {
                line[t] = P::from_i32_clamped(seg[t][l], bit_depth);
            }
        }
    } else {
        for t in taps {
            let start = (base as isize + (t as isize - 4) * xstride) as usize;
            for (p, &v) in plane[start..start + 4].iter_mut().zip(&seg[t]) {
                *p = P::from_i32_clamped(v, bit_depth);
            }
        }
    }
}

/// The filter for dE 2 (8.7.2.5.7) on the four lines of a segment, in place.
///
/// - `seg`: from `load_luma_seg`. Of each line p2, p1, p0, q0, q1 and q2 change, all
///   computed from the samples as they were. p3 and q3 stay.
/// - `tc`: tC, scaled for the bit depth, above 0. The standard clips each new value to a
///   range around the old one.
/// - Clipping to the range of samples isn't needed: `store_luma_seg` does it. Sides that
///   must stay (nDp, nDq 0) are the caller's business.
/// - Damaged streams: the samples are any of 0 to 4095 and tC is at most 24 << 4.
///
/// Much used: speed matters.
fn luma_strong_seg(seg: &mut LumaSeg, tc: i32) {
    /// p0', p1' and p2' (8-389 to 8-391) from [p0, p1, p2, p3] and [q0, q1]. The equations for
    /// q0' to q2' (8-392 to 8-394) are the same ones with the sides exchanged.
    #[inline(always)]
    fn side(near: [[i32; 4]; 4], far: [[i32; 4]; 2], tc: i32) -> [[i32; 4]; 3] {
        let mut new = [[0; 4]; 3];
        for line in 0..4 {
            let [a0, a1, a2, a3] = near.map(|tap| tap[line]);
            let [b0, b1] = far.map(|tap| tap[line]);
            let inner = a1 + a0 + b0;
            let sums = [
                (a2 + 2 * inner + b1 + 4) >> 3,
                (a2 + inner + 2) >> 2,
                (2 * a3 + 3 * a2 + inner + 4) >> 3,
            ];
            for ((new, sum), old) in new.iter_mut().zip(sums).zip([a0, a1, a2]) {
                new[line] = sum.clamp(old - 2 * tc, old + 2 * tc);
            }
        }
        new
    }
    let [p3, p2, p1, p0, q0, q1, q2, q3] = *seg;
    let [new_p0, new_p1, new_p2] = side([p0, p1, p2, p3], [q0, q1], tc);
    let [new_q0, new_q1, new_q2] = side([q0, q1, q2, q3], [p0, p1], tc);
    *seg = [p3, new_p2, new_p1, new_p0, new_q0, new_q1, new_q2, q3];
}

/// The filter for dE 1 (8.7.2.5.7) on the four lines of a segment: changes p0
/// and q0, p1 if `d_ep` (dEp 1), and q1 if `d_eq`. A line whose delta
/// reaches tC * 10 stays as it is.
#[inline(always)]
fn luma_weak_seg(seg: &mut LumaSeg, tc: i32, d_ep: bool, d_eq: bool) {
    let half_tc = tc >> 1;
    let [_, p2, p1, p0, q0, q1, q2, _] = *seg;
    // Branch-free: compute every line's filtered values, then select per
    // line between filtered and original, so the four lines vectorise.
    for l in 0..4 {
        let (p2, p1, p0, q0, q1, q2) = (p2[l], p1[l], p0[l], q0[l], q1[l], q2[l]);
        let delta = (9 * (q0 - p0) - 3 * (q1 - p1) + 8) >> 4;
        let filtered = delta.abs() < 10 * tc;
        let clipped = delta.clamp(-tc, tc);
        let new_p1 = p1 + ((((p2 + p0 + 1) >> 1) - p1 + clipped) >> 1).clamp(-half_tc, half_tc);
        let new_q1 = q1 + ((((q2 + q0 + 1) >> 1) - q1 - clipped) >> 1).clamp(-half_tc, half_tc);
        seg[3][l] = if filtered { p0 + clipped } else { p0 };
        seg[4][l] = if filtered { q0 - clipped } else { q0 };
        seg[2][l] = if filtered && d_ep { new_p1 } else { p1 };
        seg[5][l] = if filtered && d_eq { new_q1 } else { q1 };
    }
}

/// Chroma filter (8.7.2.5.8) on the 4 lines of a segment. `plane[base]` is q0 of the
/// first line; `xstride` crosses the edge, `ystride` runs along it. `no_p`, `no_q`: the
/// samples of that side stay as they are (nDp, nDq 0: PCM with
/// pcm_loop_filter_disabled_flag, transquant bypass).
fn filter_chroma_segment<P: Pixel>(
    plane: &mut [P],
    base: usize,
    xstride: isize,
    ystride: isize,
    tc: i32,
    bit_depth: u8,
    [no_p, no_q]: [bool; 2],
) {
    for line in 0..4 {
        let at = |across: isize| (base as isize + line * ystride + across * xstride) as usize;
        let [p1, p0, q0, q1] = [-2, -1, 0, 1].map(|across| plane[at(across)].to_i32());
        let delta = ((((q0 - p0) << 2) + p1 - q1 + 4) >> 3).clamp(-tc, tc);
        if !no_p {
            plane[at(-1)] = P::from_i32_clamped(p0 + delta, bit_depth);
        }
        if !no_q {
            plane[at(0)] = P::from_i32_clamped(q0 - delta, bit_depth);
        }
    }
}

// ---- The decisions for a segment ----

/// What to do with a segment (8.7.2.5.3).
enum LumaFilter {
    /// dE 0
    None,
    /// dE 1, with dEp and dEq
    Weak { d_ep: bool, d_eq: bool },
    /// dE 2
    Strong,
}

/// The decisions of 8.7.2.5.3 and 8.7.2.5.6, from the first and the last line of the segment.
#[inline(always)]
fn luma_decisions(seg: &LumaSeg, beta: i32, tc: i32) -> LumaFilter {
    let [p3, p2, p1, p0, q0, q1, q2, q3] = seg;
    let d_p = |k: usize| (p2[k] - 2 * p1[k] + p0[k]).abs();
    let d_q = |k: usize| (q2[k] - 2 * q1[k] + q0[k]).abs();
    let (dp0, dp3, dq0, dq3) = (d_p(0), d_p(3), d_q(0), d_q(3));
    if dp0 + dq0 + dp3 + dq3 >= beta {
        return LumaFilter::None;
    }
    let d_sam = |k: usize, dpq: i32| {
        2 * dpq < beta >> 2
            && (p3[k] - p0[k]).abs() + (q0[k] - q3[k]).abs() < beta >> 3
            && (p0[k] - q0[k]).abs() < (5 * tc + 1) >> 1
    };
    if d_sam(0, dp0 + dq0) && d_sam(3, dp3 + dq3) {
        return LumaFilter::Strong;
    }
    let side_threshold = (beta + (beta >> 1)) >> 3;
    LumaFilter::Weak {
        d_ep: dp0 + dp3 < side_threshold,
        d_eq: dq0 + dq3 < side_threshold,
    }
}

// ---- What applies at an edge ----

/// Whether the luma sample at `(x, y)` belongs to a block that the loop
/// filters must not modify (see `PictureState::no_filter`).
#[inline]
fn no_filter_at<P: Pixel>(state: &PictureState<P>, x: usize, y: usize) -> bool {
    state.any_no_filter
        && state
            .no_filter
            .get((y >> 2) * state.no_filter_width + (x >> 2))
            .is_some_and(|&v| v != 0)
}

/// QpY of the coding unit that covers luma sample `(x, y)`.
#[inline]
fn qp_y_at<P: Pixel>(state: &PictureState<P>, x: usize, y: usize) -> i32 {
    state.qp.at(x as u32, y as u32)
}

/// Deblocking (beta_offset, tc_offset) for an edge whose Q side starts at
/// luma `(x, y)`: those of the slice containing that sample (spec 8.7.2.5.3).
fn deblock_offsets<P: Pixel>(state: &PictureState<P>, x: usize, y: usize) -> (i32, i32) {
    let log2_ctb = state.log2_ctb_size as usize;
    let w_ctbs = state.width_in_ctbs;
    let rs = (y >> log2_ctb) * w_ctbs + (x >> log2_ctb);
    let (b, t) = state.ctb_deblock_offsets.get(rs).copied().unwrap_or((0, 0));
    (b as i32, t as i32)
}

/// Read a boundary strength from `state.edges`,
/// indexed by 4-pixel grid coordinates.
fn read_bs(bs: &[u8], pic_w: usize, x: usize, y: usize) -> i32 {
    bs[(y >> 2) * (pic_w >> 2) + (x >> 2)] as i32
}

/// Whether the 16 boundary strengths (64 luma samples) of `row` (in 4×4
/// units) starting at grid column `col` are all 0, so the edges there need
/// no work. Returns false when fewer than 16 remain in the row.
#[inline(always)]
fn bs_run_zero(bs: &[u8], bs_w: usize, row: usize, col: usize) -> bool {
    col + 16 <= bs_w
        && bs
            .get(row * bs_w + col..row * bs_w + col + 16)
            .is_some_and(|r| u128::from_ne_bytes(r.try_into().unwrap()) == 0)
}

/// Check whether a vertical edge at luma x crosses a slice boundary and
/// should be skipped because `slice_loop_filter_across_slices_enabled_flag`
/// is false on either side.
#[inline]
fn skip_vertical_slice_boundary<P: Pixel>(state: &PictureState<P>, x: usize, y: usize) -> bool {
    let log2_ctb = state.log2_ctb_size as usize;
    let left_ctb_col = (x - 1) >> log2_ctb;
    let right_ctb_col = x >> log2_ctb;
    if left_ctb_col == right_ctb_col {
        return false; // not at a CTB column boundary
    }
    let ctb_width = state.width_in_ctbs;
    let ctb_row = y >> log2_ctb;
    let left_rs = ctb_row * ctb_width + left_ctb_col;
    let right_rs = ctb_row * ctb_width + right_ctb_col;
    if !state.filter_across_tiles && state.ctb_tile_id[left_rs] != state.ctb_tile_id[right_rs] {
        return true; // tile boundary, filtering across tiles disabled
    }
    if state.ctb_slice_addr[left_rs] == state.ctb_slice_addr[right_rs] {
        return false; // same slice
    }
    // The left edge of a slice is filtered unless the slice containing the
    // Q sample (the current block) disables it (spec 8.7.2.1).
    !state.ctb_filter_across_slices[right_rs]
}

/// Check whether a horizontal edge at luma y crosses a slice or tile
/// boundary and should be skipped.
#[inline]
fn skip_horizontal_slice_boundary<P: Pixel>(state: &PictureState<P>, x: usize, y: usize) -> bool {
    let log2_ctb = state.log2_ctb_size as usize;
    let top_ctb_row = (y - 1) >> log2_ctb;
    let bot_ctb_row = y >> log2_ctb;
    if top_ctb_row == bot_ctb_row {
        return false; // not at a CTB row boundary
    }
    let ctb_width = state.width_in_ctbs;
    let ctb_col = x >> log2_ctb;
    let top_rs = top_ctb_row * ctb_width + ctb_col;
    let bot_rs = bot_ctb_row * ctb_width + ctb_col;
    if !state.filter_across_tiles && state.ctb_tile_id[top_rs] != state.ctb_tile_id[bot_rs] {
        return true; // tile boundary, filtering across tiles disabled
    }
    if state.ctb_slice_addr[top_rs] == state.ctb_slice_addr[bot_rs] {
        return false; // same slice
    }
    // As above: the Q (lower) side's slice decides.
    !state.ctb_filter_across_slices[bot_rs]
}

/// Apply the deblocking filter to the entire reconstructed picture. The
/// boundary strength tables must already be filled by the CU/TU decode.
///
/// Spec 8.7.2 filters every vertical edge of the picture before any
/// horizontal edge.
pub fn deblock_picture<P: Pixel>(state: &mut PictureState<P>, sps: &Sps, pps: &Pps) {
    let [mut y, mut u, mut v] = state.take_planes();
    for vertical in [true, false] {
        filter_luma_edges(state, sps, &mut y, vertical);
        filter_chroma_edges(state, sps, pps, [&mut u, &mut v], vertical);
    }
    state.put_planes([y, u, v]);
}

/// The distance in the plane from sample to sample across an edge, and along it.
fn strides(stride: usize, vertical: bool) -> (isize, isize) {
    if vertical {
        (1, stride as isize)
    } else {
        (stride as isize, 1)
    }
}

/// A segment of 4 lines of an edge that is to be filtered.
struct Segment {
    /// The luma location of q0,0.
    q: (usize, usize),
    bs: i32,
    /// qPL (8-347).
    qp_l: i32,
    /// nDp and nDq are 0.
    no_p: bool,
    no_q: bool,
}

/// Calls `filter` for every segment of the picture's edges in one direction whose strength is
/// `least` or more, unless filterEdgeFlag is 0 there (8.7.2.1).
///
/// One walk for all components: the edges of each lie 8 of its own samples apart and have segments
/// of 4 of its own samples. `shift_w` and `shift_h` (0 for luma) make luma samples of them, as the
/// tables go by luma locations (8.7.2.5.1 and 8.7.2.5.2).
#[inline(always)]
fn for_each_segment<P: Pixel>(
    state: &PictureState<P>,
    vertical: bool,
    (shift_w, shift_h): (u32, u32),
    least: i32,
    mut filter: impl FnMut(Segment),
) {
    let (w, h) = (state.width as usize, state.height as usize);
    // Steps in units of 4 luma samples, the entries of the tables.
    let (strengths, across, along) = if vertical {
        (&state.edges.vertical[..], 2 << shift_w, 1 << shift_h)
    } else {
        (&state.edges.horizontal[..], 2 << shift_h, 1 << shift_w)
    };
    let (column_step, row_step) = if vertical {
        (across, along)
    } else {
        (along, across)
    };
    let columns = w / 4;
    // The first edge of each direction is the picture's border.
    let first_row = if vertical { 0 } else { row_step };
    for row in (first_row..h / 4).step_by(row_step) {
        // All steps are powers of two up to 4, so each run starts with a column that counts.
        for run in (0..columns).step_by(16) {
            if bs_run_zero(strengths, columns, row, run) {
                continue;
            }
            let first = if vertical && run == 0 {
                column_step
            } else {
                run
            };
            for column in (first..columns.min(run + 16)).step_by(column_step) {
                let (x, y) = (column * 4, row * 4);
                let bs = read_bs(strengths, w, x, y);
                if bs < least {
                    continue;
                }
                let (px, py, skipped) = if vertical {
                    (x - 1, y, skip_vertical_slice_boundary(state, x, y))
                } else {
                    (x, y - 1, skip_horizontal_slice_boundary(state, x, y))
                };
                if skipped {
                    continue;
                }
                filter(Segment {
                    q: (x, y),
                    bs,
                    qp_l: (qp_y_at(state, x, y) + qp_y_at(state, px, py) + 1) >> 1,
                    no_p: no_filter_at(state, px, py),
                    no_q: no_filter_at(state, x, y),
                });
            }
        }
    }
}

/// The edge filtering process (8.7.2.5) for luma: all edges of the picture in one
/// direction, the vertical ones or the horizontal ones.
///
/// Inputs:
/// - `plane`: the luma samples, `state.y_stride` to a row. The result goes to the same
///   place.
/// - `state.edges.vertical` and `.horizontal`: bS, read with `read_bs` at the luma
///   location of q0,0. 0 means that there is nothing to filter.
/// - `state.width`, `state.height`: multiples of 8, and at least 8
///
/// What must hold:
/// - Edges lie on the 8x8 luma grid. The standard treats an edge in segments of 4 lines,
///   each with its own bS, QpL, offsets and decisions (8.7.2.5.3).
/// - The border of the picture isn't filtered, nor is an edge for which
///   `skip_vertical_slice_boundary` or `skip_horizontal_slice_boundary` says so. Don't
///   ask these for x 0 or y 0.
/// - QpQ and QpP are those at q0,0 and p0,0 (`qp_y_at`). `deblock_offsets` has the offsets
///   of the slice that holds q0,0, times 2. `beta_lookup` and `tc_lookup` give beta and tC.
/// - `luma_decisions` gives dE, dEp and dEq, `luma_strong_seg` and `luma_weak_seg` filter.
/// - Where `no_filter_at` is true for p0,0 or q0,0, the samples of that side stay as they
///   are (nDp, nDq 0). The decisions and the other side don't depend on it.
/// - Damaged streams: strengths, QPs, offsets and flags can come in any combination. That may
///   give a wrong picture, but never a panic.
///
/// Speed matters: this goes over the whole picture, and in most pictures nearly all
/// strengths are 0. `bs_run_zero` finds long runs of them.
///
/// How to divide the work into functions is the writer's choice. The small functions above
/// may change too.
fn filter_luma_edges<P: Pixel>(
    state: &PictureState<P>,
    sps: &Sps,
    plane: &mut [P],
    vertical: bool,
) {
    let (xstride, ystride) = strides(state.y_stride, vertical);
    for_each_segment(state, vertical, (0, 0), 1, |segment| {
        let (x, y) = segment.q;
        let (beta_offset, tc_offset) = deblock_offsets(state, x, y);
        let bit_depth = sps.bit_depth_luma;
        let beta = beta_lookup(segment.qp_l, beta_offset, bit_depth);
        let tc = tc_lookup(segment.qp_l, segment.bs, tc_offset, bit_depth);
        // With beta 0 dE is 0, and with tC 0 no filter changes anything: (5 * tC + 1) >> 1 and
        // tC * 10 are 0, and no difference is below that.
        if beta == 0 || tc == 0 {
            return;
        }
        let base = y * state.y_stride + x;
        let mut seg = load_luma_seg(plane, base, xstride, ystride);
        // The most samples that can change on each side.
        let reach = match luma_decisions(&seg, beta, tc) {
            LumaFilter::None => return,
            LumaFilter::Weak { d_ep, d_eq } => {
                luma_weak_seg(&mut seg, tc, d_ep, d_eq);
                2
            }
            LumaFilter::Strong => {
                luma_strong_seg(&mut seg, tc);
                3
            }
        };
        // q0 is tap 4.
        let first = if segment.no_p { 4 } else { 4 - reach };
        let end = if segment.no_q { 4 } else { 4 + reach };
        store_luma_seg(plane, base, xstride, ystride, &seg, first..end, bit_depth);
    });
}

/// The edge filtering process (8.7.2.5) for Cb and Cr: all edges of the picture in one
/// direction, the vertical ones or the horizontal ones.
///
/// Inputs:
/// - `planes`: the samples of Cb and Cr, `state.uv_stride` to a row. The results go to the
///   same place.
/// - `sps.chroma_array_type()`: with 0 there is nothing to do. SubWidthC and SubHeightC are
///   `1 << state.chroma_shift_w` and `1 << state.chroma_shift_h`.
/// - Everything else is as for `filter_luma_edges`, at luma locations.
///
/// What must hold:
/// - Edges lie on a grid of 8x8 chroma samples, whatever the format. A segment has 4
///   chroma lines.
/// - Only a segment with bS 2 is filtered, and each for itself. Its bS is the one at the
///   luma location of its q0,0.
/// - QpL is from q0,0 and p0,0 of the segment. With `pps_cb_qp_offset` or
///   `pps_cr_qp_offset` as cQpPicOffset, `chroma_tc` gives tC (8.7.2.5.5).
///   `filter_chroma_segment` filters (8.7.2.5.8).
/// - Borders of the picture, slices and tiles, and the sides that stay as they are: as
///   for luma.
/// - Damaged streams: as for luma, never a panic.
///
/// Speed matters, as for luma. The division into functions is the writer's choice.
fn filter_chroma_edges<P: Pixel>(
    state: &PictureState<P>,
    sps: &Sps,
    pps: &Pps,
    planes: [&mut [P]; 2],
    vertical: bool,
) {
    if sps.chroma_array_type() == 0 {
        return;
    }
    let shifts = (state.chroma_shift_w, state.chroma_shift_h);
    let (xstride, ystride) = strides(state.uv_stride, vertical);
    let [cb, cr] = planes;
    let mut planes = [(cb, pps.pps_cb_qp_offset), (cr, pps.pps_cr_qp_offset)];
    for_each_segment(state, vertical, shifts, 2, |segment| {
        let (x, y) = segment.q;
        let (_, tc_offset) = deblock_offsets(state, x, y);
        let bit_depth = sps.bit_depth_chroma;
        let base = (y >> shifts.1) * state.uv_stride + (x >> shifts.0);
        for (plane, qp_offset) in &mut planes {
            let tc = chroma_tc(
                segment.qp_l,
                *qp_offset,
                tc_offset,
                bit_depth,
                sps.chroma_array_type(),
            );
            // With tC 0 delta is 0.
            if tc > 0 {
                let keep = [segment.no_p, segment.no_q];
                filter_chroma_segment(plane, base, xstride, ystride, tc, bit_depth, keep);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::slice::tests::minimal_pps;
    use crate::hevc::decode::test_support::{planes_of, unfiltered_picture, Random, Samples};

    /// The last and the first Q of every value in table 8-12.
    #[test]
    fn tc_table() {
        let steps = [
            (18, 1),
            (27, 2),
            (31, 3),
            (35, 4),
            (38, 5),
            (40, 6),
            (42, 7),
            (43, 8),
            (44, 9),
            (45, 10),
            (46, 11),
            (47, 13),
            (48, 14),
            (49, 16),
            (50, 18),
            (51, 20),
            (52, 22),
            (53, 24),
        ];
        for q in 0..=53 {
            let step = steps.iter().rev().find(|step| step.0 <= q);
            assert_eq!(tc_prime(q), step.map_or(0, |step| step.1), "Q {q}");
        }
    }

    /// Q is QpC + 2 + offset, cut to 0..=53, and QpC depends on the format.
    #[test]
    fn chroma_tc_by_format() {
        // qPi 40: QpC 36 and 40, so Q 38 and 42.
        assert_eq!(chroma_tc(38, 2, 0, 8, 1), 5);
        assert_eq!(chroma_tc(38, 2, 0, 8, 2), 7);
        assert_eq!(chroma_tc(38, 2, 0, 8, 3), 7);
        assert_eq!(chroma_tc(38, 2, 0, 10, 3), 28);
        assert_eq!(chroma_tc(38, 2, 0, 12, 1), 80);
        // qPi 63, beyond 57: Q is 59, cut to 53, and 53.
        assert_eq!(chroma_tc(51, 12, 0, 8, 1), 24);
        assert_eq!(chroma_tc(51, 12, 0, 8, 3), 24);
        assert_eq!(chroma_tc(51, 12, -12, 8, 1), 13);
        assert_eq!(chroma_tc(-24, -12, -12, 12, 1), 0);
    }

    /// The filters for one line of samples, 8.7.2.5.7 and 8.7.2.5.8, and the decisions of 8.7.2.5.3, as they
    /// are written there. `s(i, k)`: q_i for i >= 0 and p_(-i-1) below, on line k.
    struct Edge<'a> {
        samples: &'a mut Samples,
        x: usize,
        y: usize,
        vertical: bool,
        max: i32,
        no_p: bool,
        no_q: bool,
    }

    impl Edge<'_> {
        fn position(&self, i: i32, k: usize) -> (usize, usize) {
            if self.vertical {
                ((self.x as i32 + i) as usize, self.y + k)
            } else {
                (self.x + k, (self.y as i32 + i) as usize)
            }
        }

        fn p(&self, i: i32, k: usize) -> i32 {
            let (x, y) = self.position(-i - 1, k);
            self.samples.at(x, y)
        }

        fn q(&self, i: i32, k: usize) -> i32 {
            let (x, y) = self.position(i, k);
            self.samples.at(x, y)
        }

        fn set_p(&mut self, i: i32, k: usize, value: i32) {
            if !self.no_p {
                let (x, y) = self.position(-i - 1, k);
                self.samples.set(x, y, value.clamp(0, self.max));
            }
        }

        fn set_q(&mut self, i: i32, k: usize, value: i32) {
            if !self.no_q {
                let (x, y) = self.position(i, k);
                self.samples.set(x, y, value.clamp(0, self.max));
            }
        }

        /// Returns dE.
        fn luma(&mut self, beta: i32, tc: i32) -> usize {
            let dp0 = (self.p(2, 0) - 2 * self.p(1, 0) + self.p(0, 0)).abs();
            let dp3 = (self.p(2, 3) - 2 * self.p(1, 3) + self.p(0, 3)).abs();
            let dq0 = (self.q(2, 0) - 2 * self.q(1, 0) + self.q(0, 0)).abs();
            let dq3 = (self.q(2, 3) - 2 * self.q(1, 3) + self.q(0, 3)).abs();
            let (dpq0, dpq3) = (dp0 + dq0, dp3 + dq3);
            let (dp, dq) = (dp0 + dp3, dq0 + dq3);
            if dpq0 + dpq3 >= beta {
                return 0;
            }
            let d_sam = |k: usize, dpq: i32| {
                dpq < (beta >> 2)
                    && (self.p(3, k) - self.p(0, k)).abs() + (self.q(0, k) - self.q(3, k)).abs()
                        < (beta >> 3)
                    && (self.p(0, k) - self.q(0, k)).abs() < (5 * tc + 1) >> 1
            };
            let d_e = if d_sam(0, 2 * dpq0) && d_sam(3, 2 * dpq3) {
                2
            } else {
                1
            };
            let d_ep = dp < (beta + (beta >> 1)) >> 3;
            let d_eq = dq < (beta + (beta >> 1)) >> 3;
            for k in 0..4 {
                let [p0, p1, p2, p3] = [0, 1, 2, 3].map(|i| self.p(i, k));
                let [q0, q1, q2, q3] = [0, 1, 2, 3].map(|i| self.q(i, k));
                if d_e == 2 {
                    let near = |old: i32, new: i32| new.clamp(old - 2 * tc, old + 2 * tc);
                    self.set_p(
                        0,
                        k,
                        near(p0, (p2 + 2 * p1 + 2 * p0 + 2 * q0 + q1 + 4) >> 3),
                    );
                    self.set_p(1, k, near(p1, (p2 + p1 + p0 + q0 + 2) >> 2));
                    self.set_p(2, k, near(p2, (2 * p3 + 3 * p2 + p1 + p0 + q0 + 4) >> 3));
                    self.set_q(
                        0,
                        k,
                        near(q0, (p1 + 2 * p0 + 2 * q0 + 2 * q1 + q2 + 4) >> 3),
                    );
                    self.set_q(1, k, near(q1, (p0 + q0 + q1 + q2 + 2) >> 2));
                    self.set_q(2, k, near(q2, (p0 + q0 + q1 + 3 * q2 + 2 * q3 + 4) >> 3));
                    continue;
                }
                let delta = (9 * (q0 - p0) - 3 * (q1 - p1) + 8) >> 4;
                if delta.abs() >= tc * 10 {
                    continue;
                }
                let delta = delta.clamp(-tc, tc);
                self.set_p(0, k, p0 + delta);
                self.set_q(0, k, q0 - delta);
                let half = tc >> 1;
                if d_ep {
                    let delta_p = (((p2 + p0 + 1) >> 1) - p1 + delta) >> 1;
                    self.set_p(1, k, p1 + delta_p.clamp(-half, half));
                }
                if d_eq {
                    let delta_q = (((q2 + q0 + 1) >> 1) - q1 - delta) >> 1;
                    self.set_q(1, k, q1 + delta_q.clamp(-half, half));
                }
            }
            d_e
        }

        fn chroma(&mut self, tc: i32) {
            for k in 0..4 {
                let [p0, p1, q0, q1] = [self.p(0, k), self.p(1, k), self.q(0, k), self.q(1, k)];
                let delta = ((((q0 - p0) << 2) + p1 - q1 + 4) >> 3).clamp(-tc, tc);
                self.set_p(0, k, p0 + delta);
                self.set_q(0, k, q0 - delta);
            }
        }
    }

    /// Whole pictures against the standard, segment by segment: with edges of every strength, QPs
    /// of every size, slices and tiles, and samples that must stay.
    fn check_pictures<P: Pixel>(bit_depth: u8, chroma_format_idc: u32) {
        let mut random = Random::new(u64::from(bit_depth) * 10 + u64::from(chroma_format_idc));
        let mut seen = [0; 3];
        for round in 0..60 {
            let (sps, _, mut state) =
                unfiltered_picture::<P>(&mut random, bit_depth, chroma_format_idc);
            let (w, h) = (state.width as usize, state.height as usize);
            let mut pps = minimal_pps();
            pps.pps_cb_qp_offset = random.between(-12, 12);
            pps.pps_cr_qp_offset = random.between(-12, 12);
            let lowest = if round % 2 == 0 {
                25
            } else {
                -6 * (i32::from(bit_depth) - 8)
            };
            for y in (0..h as u32).step_by(8) {
                for x in (0..w as u32).step_by(8) {
                    state.qp.start_chain(random.between(lowest, 51));
                    state.qp.finish_coding_unit(x, y, 3);
                }
            }
            for rs in 0..state.ctb_deblock_offsets.len() {
                let first = state.ctb_slice_addr[rs] as usize;
                state.ctb_deblock_offsets[rs] = if first == rs {
                    let mut offset = || 2 * random.between(-6, 6) as i8;
                    (offset(), offset())
                } else {
                    state.ctb_deblock_offsets[first]
                };
            }
            // In a third of the pictures there are few edges, with long runs of 0 between them.
            let one_in = if round % 3 == 0 { 40 } else { 1 };
            let mut strength = || match random.below(one_in) {
                0 => random.below(3) as u8,
                _ => 0,
            };
            for y in (0..h).step_by(4) {
                for x in (0..w).step_by(4) {
                    let block = y / 4 * (w / 4) + x / 4;
                    if x > 0 && x % 8 == 0 {
                        state.edges.vertical[block] = strength();
                    }
                    if y > 0 && y % 8 == 0 {
                        state.edges.horizontal[block] = strength();
                    }
                }
            }

            let mut expected = planes_of(&state);
            for vertical in [true, false] {
                for (c_idx, samples) in expected.iter_mut().enumerate() {
                    let (sub_w, sub_h) = if c_idx == 0 {
                        (1, 1)
                    } else {
                        (1 << state.chroma_shift_w, 1 << state.chroma_shift_h)
                    };
                    for y in (0..samples.height).step_by(if vertical { 4 } else { 8 }) {
                        for x in (0..samples.width).step_by(if vertical { 8 } else { 4 }) {
                            if vertical && x == 0 || !vertical && y == 0 {
                                continue;
                            }
                            // The luma locations of q0,0 and p0,0.
                            let q = (x * sub_w, y * sub_h);
                            let p = if vertical {
                                (q.0 - 1, q.1)
                            } else {
                                (q.0, q.1 - 1)
                            };
                            let block = q.1 / 4 * (w / 4) + q.0 / 4;
                            let bs = if vertical {
                                state.edges.vertical[block]
                            } else {
                                state.edges.horizontal[block]
                            };
                            let ctb = |(x, y): (usize, usize)| {
                                (y >> state.log2_ctb_size) * state.width_in_ctbs
                                    + (x >> state.log2_ctb_size)
                            };
                            let (ctb_p, ctb_q) = (ctb(p), ctb(q));
                            let same = |table: &[i32]| table[ctb_p] == table[ctb_q];
                            // filterEdgeFlag 0 (8.7.2.1).
                            if !same(&state.ctb_slice_addr)
                                && !state.ctb_filter_across_slices[ctb_q]
                                || state.ctb_tile_id[ctb_p] != state.ctb_tile_id[ctb_q]
                                    && !state.filter_across_tiles
                            {
                                continue;
                            }
                            if bs == 0 || c_idx > 0 && bs < 2 {
                                continue;
                            }
                            let qp = |(x, y): (usize, usize)| state.qp.at(x as u32, y as u32);
                            let protected = |(x, y): (usize, usize)| {
                                state.no_filter[y / 4 * state.no_filter_width + x / 4] == 1
                            };
                            let (beta_offset, tc_offset) = state.ctb_deblock_offsets[ctb_q];
                            let (beta_offset, tc_offset) =
                                (i32::from(beta_offset), i32::from(tc_offset));
                            let mut edge = Edge {
                                samples,
                                x,
                                y,
                                vertical,
                                max: (1 << bit_depth) - 1,
                                no_p: protected(p),
                                no_q: protected(q),
                            };
                            let scale = 1 << (bit_depth - 8);
                            let qp_l = (qp(q) + qp(p) + 1) >> 1;
                            if c_idx == 0 {
                                let beta = BETA_TABLE[(qp_l + beta_offset).clamp(0, 51) as usize];
                                let q = qp_l + 2 * (i32::from(bs) - 1) + tc_offset;
                                let tc = tc_prime(q.clamp(0, 53)) * scale;
                                seen[edge.luma(i32::from(beta) * scale, tc)] += 1;
                            } else {
                                let offset = [pps.pps_cb_qp_offset, pps.pps_cr_qp_offset];
                                let qp_i = qp_l + offset[c_idx - 1];
                                let qp_c = chroma_qp(qp_i, chroma_format_idc);
                                let q = (qp_c + 2 + tc_offset).clamp(0, 53);
                                edge.chroma(tc_prime(q) * scale);
                            }
                        }
                    }
                }
            }
            deblock_picture(&mut state, &sps, &pps);
            for (c_idx, (got, expected)) in planes_of(&state).iter().zip(&expected).enumerate() {
                let what =
                    format!("{bit_depth} bits, format {chroma_format_idc}, {round}, {c_idx}");
                got.assert_same(expected, &what);
            }
        }
        assert!(seen.iter().all(|&n| n > 150), "{seen:?}");
    }

    #[test]
    fn deblocking_follows_the_standard() {
        for chroma_format_idc in 1..=3 {
            check_pictures::<u8>(8, chroma_format_idc);
            check_pictures::<u16>(10, chroma_format_idc);
            check_pictures::<u16>(12, chroma_format_idc);
        }
    }

    /// (8-389) to (8-394), worked out by hand.
    #[test]
    fn strong_filter_by_hand() {
        // p3 to q3 of each line
        let lines = [
            [10, 10, 10, 10, 20, 20, 20, 20],
            [10, 10, 10, 10, 20, 20, 20, 20],
            [0, 0, 0, 0, 4095, 4095, 4095, 4095],
            [7, 3, 9, 1, 8, 2, 6, 4],
        ];
        let filtered = [
            // p0: (10 + 20 + 20 + 40 + 20 + 4) >> 3 = 14; p1: (50 + 2) >> 2 = 13;
            // p2: (20 + 30 + 10 + 10 + 20 + 4) >> 3 = 11; q0: (10 + 20 + 40 + 40 + 20 + 4) >> 3 = 16;
            // q1: (70 + 2) >> 2 = 18; q2: (10 + 20 + 20 + 60 + 40 + 4) >> 3 = 19
            ([10, 11, 13, 14, 16, 18, 19, 20], 384),
            // The same with at most 2 * tC = 2 away from the old value
            ([10, 11, 12, 12, 18, 18, 19, 20], 1),
            // p0: (2 * 4095 + 4095 + 4) >> 3 = 1536, cut to 768; p1: 4097 >> 2 = 1024, cut;
            // p2: 4099 >> 3 = 512. The other side: 4095 - 768, 4095 - 768; and
            // (6 * 4095 + 4095 + 4) >> 3 = 3583
            ([0, 512, 768, 768, 3327, 3327, 3583, 4095], 384),
            // p0: (3 + 18 + 2 + 16 + 2 + 4) >> 3 = 5; p1: (21 + 2) >> 2 = 5;
            // p2: (14 + 9 + 18 + 4) >> 3 = 5; q0: (9 + 2 + 16 + 4 + 6 + 4) >> 3 = 5;
            // q1: (17 + 2) >> 2 = 4; q2: (11 + 18 + 8 + 4) >> 3 = 5
            ([7, 5, 5, 5, 5, 4, 5, 4], 384),
        ];
        for (k, (line, (expected, tc))) in lines.into_iter().zip(filtered).enumerate() {
            let mut seg = [[0; 4]; 8];
            for (tap, value) in seg.iter_mut().zip(line) {
                tap[k] = value;
            }
            luma_strong_seg(&mut seg, tc);
            assert_eq!(seg.map(|tap| tap[k]), expected, "line {k}");
        }
    }

    /// Strengths at the border of the picture and off the grid of 8x8 samples count for nothing, and
    /// neither they nor the ends of all ranges do any harm.
    #[test]
    fn edges_off_the_grid_are_not_filtered() {
        let mut random = Random::new(77);
        for round in 0..120 {
            let chroma_format_idc = 1 + round % 3;
            let (sps, _, mut state) =
                unfiltered_picture::<u16>(&mut random, 12, chroma_format_idc as u32);
            let mut pps = minimal_pps();
            pps.pps_cb_qp_offset = [-12, 12][round % 2];
            pps.pps_cr_qp_offset = 12;
            state
                .ctb_deblock_offsets
                .fill([(-12, 12), (12, -12)][round % 2]);
            for y in (0..state.height).step_by(8) {
                for x in (0..state.width).step_by(8) {
                    state.qp.start_chain([-24, 51][random.below(2) as usize]);
                    state.qp.finish_coding_unit(x, y, 3);
                }
            }
            let before = planes_of(&state);
            let columns = (state.width / 4) as usize;
            for (block, bs) in state.edges.vertical.iter_mut().enumerate() {
                let column = block % columns;
                *bs = if column == 0 || column % 2 == 1 { 2 } else { 0 };
            }
            for (block, bs) in state.edges.horizontal.iter_mut().enumerate() {
                let row = block / columns;
                *bs = if row == 0 || row % 2 == 1 { 2 } else { 0 };
            }
            deblock_picture(&mut state, &sps, &pps);
            for (got, before) in planes_of(&state).iter().zip(&before) {
                got.assert_same(before, "off the grid");
            }
            // All of them
            state.edges.vertical.fill(2);
            state.edges.horizontal.fill(2);
            deblock_picture(&mut state, &sps, &pps);
        }
    }
}
