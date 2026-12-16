//! HEVC intra prediction of samples (spec 8.4.4.2): reference samples with their substitution and
//! filtering, and the planar, DC and angular modes. Which samples are available, and the order of the
//! steps, is in `intra.rs`.
//!
//! Layout convention: `top` and `left` are slices of length `2 * size + 1`,
//! where index 0 corresponds to the corner sample `p[-1][-1]` (top-left) and
//! indices 1..=size cover the immediate neighbors. The "extended" right and
//! bottom samples occupy indices size+1..=2*size.

use crate::hevc::decode::pixel::Pixel;

/// Which groups of reference samples of a block are available.
#[derive(Debug, Clone, Copy, Default)]
pub struct ReferenceAvailability {
    pub up_left: bool,
    pub up: bool,
    pub up_right: bool,
    pub left: bool,
    pub bottom_left: bool,
}

/// Reference samples per side for the largest intra block (32x32): the
/// corner plus 2 * 32 samples. Fixed-size, so building references for a
/// transform block does not allocate; only the first `2 * size + 1`
/// entries are meaningful.
pub const MAX_REF_LEN: usize = 2 * 32 + 1;
/// A `top` or `left` reference array (see `MAX_REF_LEN`).
pub type RefSamples<P> = [P; MAX_REF_LEN];
/// Build the `top` and `left` reference sample arrays for a TU at `(x0, y0)`
/// of size `size = 1 << log2_size`. Returns `(top, left)` each of length
/// `2 * size + 1`, where index 0 is the corner.
///
/// `plane` is the picture plane (luma or chroma) the TU lives in, indexed
/// in raster order with row stride `stride`. `pic_w` / `pic_h` are the
/// dimensions of `plane`.
///
/// `avail` reflects which directional neighbors have been **decoded already**
/// (per spec 8.4.4.2.2). For each unavailable group, the substitution rule
/// fills it from the nearest available sample.
#[allow(clippy::too_many_arguments)]
pub fn build_reference_samples<P: Pixel, S: std::ops::Index<usize, Output = P> + ?Sized>(
    plane: &S,
    stride: usize,
    pic_w: usize,
    pic_h: usize,
    x0: usize,
    y0: usize,
    log2_size: u8,
    bit_depth: u8,
    avail: ReferenceAvailability,
    intra_only: Option<(&[bool], &[bool])>,
) -> (RefSamples<P>, RefSamples<P>) {
    let size = 1usize << log2_size;
    let mut top = [P::zero(); MAX_REF_LEN];
    let mut left = [P::zero(); MAX_REF_LEN];

    // Track per-sample availability so we can substitute the unavailable
    // ones afterwards. `top_avail[i]` covers `top[i]` (i = 0 is the corner).
    let mut top_avail = [false; MAX_REF_LEN];
    let mut left_avail = [false; MAX_REF_LEN];

    // Corner (p[-1][-1]).
    if avail.up_left && x0 > 0 && y0 > 0 {
        let v = plane[(y0 - 1) * stride + (x0 - 1)];
        top[0] = v;
        left[0] = v;
        top_avail[0] = true;
        left_avail[0] = true;
    }

    // Top row (p[0..size-1][-1]).
    if avail.up && y0 > 0 {
        for i in 0..size {
            top[1 + i] = plane[(y0 - 1) * stride + (x0 + i)];
            top_avail[1 + i] = true;
        }
    }

    // Top-right extension (p[size..2*size-1][-1]).
    if avail.up_right && y0 > 0 {
        let avail_x = pic_w.saturating_sub(x0 + size);
        let count = avail_x.min(size);
        for i in 0..count {
            top[1 + size + i] = plane[(y0 - 1) * stride + (x0 + size + i)];
            top_avail[1 + size + i] = true;
        }
    }

    // Left column (p[-1][0..size-1]).
    if avail.left && x0 > 0 {
        for i in 0..size {
            left[1 + i] = plane[(y0 + i) * stride + (x0 - 1)];
            left_avail[1 + i] = true;
        }
    }

    // Bottom-left extension (p[-1][size..2*size-1]).
    if avail.bottom_left && x0 > 0 {
        let avail_y = pic_h.saturating_sub(y0 + size);
        let count = avail_y.min(size);
        for i in 0..count {
            left[1 + size + i] = plane[(y0 + size + i) * stride + (x0 - 1)];
            left_avail[1 + size + i] = true;
        }
    }

    // constrained_intra_pred: samples of non-intra blocks are unavailable.
    if let Some((top_intra, left_intra)) = intra_only {
        for (a, &ok) in top_avail.iter_mut().zip(top_intra) {
            *a &= ok;
        }
        for (a, &ok) in left_avail.iter_mut().zip(left_intra) {
            *a &= ok;
        }
    }

    // ---- Substitution per spec 8.4.4.2.2 ----
    // If everything is unavailable, fill with the default value.
    let any_top_avail = top_avail.iter().any(|&a| a);
    let any_left_avail = left_avail.iter().any(|&a| a);
    if !any_top_avail && !any_left_avail {
        let fill = P::from_i32_clamped(
            crate::hevc::decode::pixel::default_ref_sample(bit_depth),
            bit_depth,
        );
        for v in top.iter_mut() {
            *v = fill;
        }
        for v in left.iter_mut() {
            *v = fill;
        }
        return (top, left);
    }

    // Concatenate top and left into a single 4*size+1 array, scan from the
    // bottom-left corner upward to find the first available sample, then
    // fill leftward (along the left column upward) and rightward (along the
    // top row) using the nearest available value. This matches the spec's
    // unified substitution loop.
    //
    // Index layout in the unified array:
    //   [0..2*size]       = left[2*size..0]  (bottom-left to top-left, reversed)
    //   [2*size]          = corner
    //   [2*size+1..4*size+1] = top[1..2*size+1]
    let total = 4 * size + 1;
    let mut ref_array = [P::zero(); 2 * MAX_REF_LEN - 1];
    let mut ref_avail = [false; 2 * MAX_REF_LEN - 1];
    // left, reversed: index 0 = left[2*size], index 2*size-1 = left[1]
    for i in 0..2 * size {
        ref_array[i] = left[2 * size - i];
        ref_avail[i] = left_avail[2 * size - i];
    }
    // corner
    ref_array[2 * size] = top[0];
    ref_avail[2 * size] = top_avail[0];
    // top: index 2*size+1..4*size+1 = top[1..2*size+1]
    for i in 0..2 * size {
        ref_array[2 * size + 1 + i] = top[1 + i];
        ref_avail[2 * size + 1 + i] = top_avail[1 + i];
    }

    // Find the first available sample (lowest index).
    let first = ref_avail.iter().position(|&a| a).unwrap();
    let first_val = ref_array[first];
    // Fill everything before `first` with first_val.
    for v in ref_array.iter_mut().take(first) {
        *v = first_val;
    }
    for a in ref_avail.iter_mut().take(first) {
        *a = true;
    }
    // Fill forward: any unavailable sample takes the value of the previous one.
    for i in (first + 1)..total {
        if !ref_avail[i] {
            ref_array[i] = ref_array[i - 1];
            ref_avail[i] = true;
        }
    }

    // Unpack back into top/left.
    for i in 0..2 * size {
        left[2 * size - i] = ref_array[i];
    }
    top[0] = ref_array[2 * size];
    left[0] = ref_array[2 * size];
    for i in 0..2 * size {
        top[1 + i] = ref_array[2 * size + 1 + i];
    }

    (top, left)
}

/// PLANAR intra prediction (spec 8.4.4.2.4).
///
/// `top` is indexed `[0..=2*size]` with `top[0] = p[-1][-1]` (corner) and
/// `top[i+1] = p[i][-1]` for `i = 0..2*size-1`. Same for `left` along the
/// vertical axis.
///
/// `dst` is the destination buffer of `size * size` samples in row-major
/// order with row stride `dst_stride`.
pub fn predict_planar<P: Pixel>(
    dst: &mut [P],
    dst_stride: usize,
    top: &[P],
    left: &[P],
    log2_size: u8,
    bit_depth: u8,
) {
    let size = 1usize << log2_size;
    let top_p = &top[1..];
    let left_p = &left[1..];

    let shift = log2_size as u32 + 1;
    for y in 0..size {
        for x in 0..size {
            let pred = (size - 1 - x) as i32 * left_p[y].to_i32()
                + (x + 1) as i32 * top_p[size].to_i32()
                + (size - 1 - y) as i32 * top_p[x].to_i32()
                + (y + 1) as i32 * left_p[size].to_i32()
                + size as i32;
            dst[y * dst_stride + x] = P::from_i32_clamped(pred >> shift, bit_depth);
        }
    }
}

/// DC intra prediction, mode 1 (8.4.4.2.5).
///
/// - `dst`: the samples of the block, `1 << log2_size` (4 to 32) a side, with `dst_stride`
///   from row to row. Other samples between the rows must stay as they are. The slice can
///   end with the block's last sample.
/// - `top[1 + x]` is p[ x ][ -1 ] and `left[1 + y]` is p[ -1 ][ y ]. Entry 0 of each is
///   the corner, p[ -1 ][ -1 ]. All of them are there: what wasn't available has been
///   substituted.
/// - `edge_filter`: whether the first row and the first column are smoothed as the standard
///   says for cIdx 0. False for chroma, and where the stream turns it off. A block of 32
///   isn't smoothed even if it is true.
/// - `bit_depth`: that of the component
/// - Damaged streams: the neighbours can have any value of their bit depth. Nothing else
///   depends on the stream.
pub fn predict_dc<P: Pixel>(
    dst: &mut [P],
    dst_stride: usize,
    top: &[P],
    left: &[P],
    log2_size: u8,
    edge_filter: bool,
    bit_depth: u8,
) {
    let size = 1usize << log2_size;
    let (above, beside) = (&top[1..=size], &left[1..=size]);
    let sum = |side: &[P]| side.iter().map(|p| p.to_i32()).sum::<i32>();
    // (8-47)
    let dc = (sum(above) + sum(beside) + size as i32) >> (log2_size + 1);
    let value = P::from_i32_clamped(dc, bit_depth);
    for row in dst.chunks_mut(dst_stride).take(size) {
        row[..size].fill(value);
    }
    if !edge_filter || size == 32 {
        return;
    }
    // (8-49) and (8-50). The first sample, which has two neighbours, comes last.
    let smooth = |p: &P| P::from_i32_clamped((p.to_i32() + 3 * dc + 2) >> 2, bit_depth);
    for (sample, p) in dst.iter_mut().zip(above) {
        *sample = smooth(p);
    }
    for (row, p) in dst.chunks_mut(dst_stride).zip(beside) {
        row[0] = smooth(p);
    }
    let corner = beside[0].to_i32() + 2 * dc + above[0].to_i32() + 2; // (8-48)
    dst[0] = P::from_i32_clamped(corner >> 2, bit_depth);
}

/// Angular intra prediction, modes 2 to 34 (8.4.4.2.6).
///
/// `top` / `left` use the same layout as `predict_planar`: index 0 = corner
/// sample p[-1][-1], indices 1..=2*size = neighbors / extensions. The samples
/// go to `dst`, rows `dst_stride` apart.
///
/// `edge_filter`: the filter at the block's edge for the horizontal and the
/// vertical mode may be used. The caller knows cIdx and
/// disableIntraBoundaryFilter; the conditions on mode and nTbS are to be checked
/// here.
///
/// Much used: speed matters, so no allocation, and loops over whole rows.
#[allow(clippy::too_many_arguments)]
pub fn predict_angular<P: Pixel>(
    dst: &mut [P],
    dst_stride: usize,
    top: &[P],
    left: &[P],
    log2_size: u8,
    mode: u8,
    edge_filter: bool,
    bit_depth: u8,
) {
    let size = 1usize << log2_size;
    // The modes from 18 on predict from the row above along columns. The others are the same with rows and
    // columns swapped.
    let vertical = mode >= 18;
    let (main, side) = if vertical { (top, left) } else { (left, top) };
    let angle = INTRA_PRED_ANGLE[usize::from(mode.clamp(2, 34) - 2)];

    // ref[ ], with ref[0] at index 32: at most 32 samples lie before it, and 64 behind.
    const ORIGIN: usize = 32;
    let mut refs = [P::zero(); ORIGIN + MAX_REF_LEN];
    refs[ORIGIN..=ORIGIN + 2 * size].copy_from_slice(&main[..=2 * size]);
    let last = (size as i32 * angle) >> 5;
    if last < -1 {
        // Angles below 0 look at the other side as well, projected onto this one (8-54, 8-62).
        let inv_angle = INV_ANGLE[usize::from(mode - 11)];
        for x in last..=-1 {
            let along_side = (x * inv_angle + 128) >> 8;
            refs[(ORIGIN as i32 + x) as usize] = side[along_side as usize];
        }
    }

    if vertical {
        angular_rows(dst, dst_stride, &refs, ORIGIN, angle, size, bit_depth);
    } else if size <= 8 {
        let mut columns = [P::zero(); 8 * 8];
        angular_rows(&mut columns, size, &refs, ORIGIN, angle, size, bit_depth);
        transpose(dst, dst_stride, &columns, size);
    } else {
        let mut columns = [P::zero(); 32 * 32];
        angular_rows(&mut columns, size, &refs, ORIGIN, angle, size, bit_depth);
        transpose(dst, dst_stride, &columns, size);
    }

    // Straight down or across: the first column or row follows the samples beside it (8-60, 8-68).
    if angle == 0 && edge_filter && size < 32 {
        let corner = main[0].to_i32();
        let step = if vertical { dst_stride } else { 1 };
        for (i, sample) in side[1..=size].iter().enumerate() {
            let value = main[1].to_i32() + ((sample.to_i32() - corner) >> 1);
            dst[i * step] = P::from_i32_clamped(value, bit_depth);
        }
    }
}

/// intraPredAngle (table 8-5) for the modes from 2 on.
const INTRA_PRED_ANGLE: [i32; 33] = [
    32, 26, 21, 17, 13, 9, 5, 2, 0, -2, -5, -9, -13, -17, -21, -26, // 2 to 17
    -32, -26, -21, -17, -13, -9, -5, -2, 0, 2, 5, 9, 13, 17, 21, 26, 32, // 18 to 34
];

/// invAngle (table 8-6) for the modes 11 to 25, those with an angle below 0.
const INV_ANGLE: [i32; 15] = [
    -4096, -1638, -910, -630, -482, -390, -315, -256, // 11 to 18
    -315, -390, -482, -630, -910, -1638, -4096, // 19 to 25
];

/// The samples for a direction that comes from above (8-57, 8-58), row by row. `refs[origin]` is
/// ref[0].
#[inline(always)]
fn angular_rows<P: Pixel>(
    dst: &mut [P],
    stride: usize,
    refs: &[P],
    origin: usize,
    angle: i32,
    size: usize,
    bit_depth: u8,
) {
    for (y, row) in dst.chunks_mut(stride).take(size).enumerate() {
        let distance = (y as i32 + 1) * angle;
        let (idx, fact) = (distance >> 5, distance & 31);
        let start = (origin as i32 + idx + 1) as usize;
        let row = &mut row[..size];
        if fact == 0 {
            row.copy_from_slice(&refs[start..start + size]);
            continue;
        }
        let pairs = refs[start..start + size].iter().zip(&refs[start + 1..]);
        for (sample, (near, far)) in row.iter_mut().zip(pairs) {
            let sum = (32 - fact) * near.to_i32() + fact * far.to_i32() + 16;
            *sample = P::from_i32_clamped(sum >> 5, bit_depth);
        }
    }
}

/// Writes the block whose columns are the rows of `columns`.
#[inline(always)]
fn transpose<P: Pixel>(dst: &mut [P], stride: usize, columns: &[P], size: usize) {
    for (y, row) in dst.chunks_mut(stride).take(size).enumerate() {
        for (sample, column) in row[..size].iter_mut().zip(columns.chunks_exact(size)) {
            *sample = column[y];
        }
    }
}

/// Filtering of the reference samples (spec 8.4.4.2.3) in place, if filterFlag is
/// 1 for this block; else nothing happens. That depends on
/// mode, nTbS, cIdx and ChromaArrayType. With biIntFlag the samples are
/// interpolated between the ends, else each is smoothed with its neighbours.
///
/// `mode`: predModeIntra, 0 to 34. `c_idx`: 0 for luma. `strong_intra_smoothing_
/// enabled`: the flag in the SPS. The caller has checked
/// `intra_smoothing_disabled_flag` (and, so far, that the mode isn't DC).
/// Index 0 of both arrays is the corner p[-1][-1], and must be the same in
/// both afterwards. Only the first `2 * size + 1` entries count.
#[allow(clippy::too_many_arguments)]
pub fn filter_reference_samples<P: Pixel>(
    top: &mut RefSamples<P>,
    left: &mut RefSamples<P>,
    log2_size: u8,
    mode: u8,
    strong_intra_smoothing_enabled: bool,
    c_idx: u8,
    chroma_format_idc: u32,
    bit_depth: u8,
) {
    // filterFlag. The closer a direction is to straight across (10) or down (26), the larger a block must be.
    // Planar, as mode 0, is far from both. Blocks of 4x4 are never filtered.
    if c_idx > 0 && chroma_format_idc != 3 {
        return;
    }
    let min_dist_ver_hor = mode.abs_diff(26).min(mode.abs_diff(10));
    let intra_hor_ver_dist_thres = match log2_size {
        3 => 7,
        4 => 1,
        5 => 0,
        _ => return,
    };
    if mode == 1 || min_dist_ver_hor <= intra_hor_ver_dist_thres {
        return;
    }

    let last = 2usize << log2_size;
    let corner = top[0].to_i32();
    // biIntFlag: both sides are almost straight lines.
    let is_straight = |side: &RefSamples<P>| {
        let bend = corner + side[last].to_i32() - 2 * side[last / 2].to_i32();
        bend.abs() < 1 << (bit_depth - 5)
    };
    if strong_intra_smoothing_enabled
        && c_idx == 0
        && log2_size == 5
        && is_straight(top)
        && is_straight(left)
    {
        for side in [top, left] {
            let end = side[64].to_i32();
            for i in 1..64 {
                let sum = (64 - i) * corner + i * end + 32;
                side[i as usize] = P::from_i32_clamped(sum >> 6, bit_depth);
            }
        }
        return;
    }

    let corner_sum = left[1].to_i32() + 2 * corner + top[1].to_i32() + 2;
    for side in [top, left] {
        let mut before = corner;
        for i in 1..last {
            let current = side[i].to_i32();
            let sum = before + 2 * current + side[i + 1].to_i32() + 2;
            side[i] = P::from_i32_clamped(sum >> 2, bit_depth);
            before = current;
        }
        side[0] = P::from_i32_clamped(corner_sum >> 2, bit_depth);
    }
}

/// Add a residual block to a prediction in place, clipping to the valid
/// pixel range. `residual` and `dst` are the same shape (`size * size`);
/// `dst_stride` is the row stride of `dst`. Used by callers to combine the
/// intra prediction with the inverse-transformed residual.
pub fn add_residual<P: Pixel>(
    dst: &mut [P],
    dst_stride: usize,
    residual: &[i16],
    log2_size: u8,
    bit_depth: u8,
) {
    let size = 1usize << log2_size;
    for y in 0..size {
        for x in 0..size {
            let pixel = dst[y * dst_stride + x].to_i32() + residual[y * size + x] as i32;
            dst[y * dst_stride + x] = P::from_i32_clamped(pixel, bit_depth);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::test_support::Random;

    /// With no available neighbors, reference samples must be filled with
    /// the bit-depth midpoint (128 for 8-bit).
    #[test]
    fn test_no_neighbors_fills_with_midpoint() {
        let plane = vec![0u8; 0];
        let avail = ReferenceAvailability::default();
        let (top, left) = build_reference_samples(&plane, 0, 0, 0, 0, 0, 4, 8, avail, None);
        // Fixed-size arrays; the first 2 * 16 + 1 entries are meaningful.
        assert_eq!(top.len(), MAX_REF_LEN);
        assert_eq!(left.len(), MAX_REF_LEN);
        assert!(top.iter().all(|&p| p == 128));
        assert!(left.iter().all(|&p| p == 128));
    }

    /// With only the left column available (e.g., CTU 2 of a 32×32 picture
    /// with --ctu 16, where CTU 1 has been decoded), the substitution rule
    /// extends the bottom-most available left sample upward into the
    /// corner and across the top row.
    #[test]
    fn test_left_only_substitution() {
        // 32-wide picture with CTU 1 (cols 0..15) decoded as all 0x7E.
        let stride = 32;
        let plane: Vec<u8> = (0..32 * 16).map(|_| 0x7E).collect();
        let avail = ReferenceAvailability {
            up_left: false,
            up: false,
            up_right: false,
            left: true,
            bottom_left: false,
        };
        // Building refs for CTU 2 at (16, 0), size 16x16. The left column
        // pulls from plane[(0..15) * stride + 15], all 0x7E.
        let (top, left) = build_reference_samples(&plane, stride, 32, 16, 16, 0, 4, 8, avail, None);
        // The 16 immediate left neighbors should be 0x7E.
        for i in 0..16 {
            assert_eq!(left[1 + i], 0x7E, "left[{}]", 1 + i);
        }
        // Substitution: corner and top row inherit the topmost available
        // left value (which is 0x7E since the entire left column is 0x7E).
        assert_eq!(top[0], 0x7E, "corner");
        for i in 0..32 {
            assert_eq!(top[1 + i], 0x7E, "top[{}]", 1 + i);
        }
        // Bottom-left extension: filled by forward propagation from the
        // last available left sample (still 0x7E).
        for i in 16..32 {
            assert_eq!(left[1 + i], 0x7E, "left ext[{}]", 1 + i);
        }
    }

    /// PLANAR with all-128 reference samples must produce all-128 prediction.
    #[test]
    fn test_planar_uniform_neighbors() {
        let top = vec![128u8; 33];
        let left = vec![128u8; 33];
        let mut dst = vec![0u8; 256];
        predict_planar(&mut dst, 16, &top, &left, 4, 8);
        assert!(dst.iter().all(|&p| p == 128), "first row: {:?}", &dst[..16]);
    }

    /// DC with all-128 reference samples must produce all-128 prediction —
    /// the corner-and-edge filter on a uniform input is also a no-op.
    #[test]
    fn test_dc_uniform_neighbors_with_filter() {
        let top = vec![128u8; 33];
        let left = vec![128u8; 33];
        let mut dst = vec![0u8; 256];
        predict_dc(&mut dst, 16, &top, &left, 4, true, 8);
        assert!(dst.iter().all(|&p| p == 128));
    }

    /// `add_residual` clamps to [0, 255] and adds element-by-element.
    #[test]
    fn test_add_residual_basic() {
        let mut dst = vec![128u8; 16];
        let mut residual = vec![0i16; 16];
        residual[0] = 10;
        residual[1] = -200;
        residual[2] = 200;
        add_residual(&mut dst, 4, &residual, 2, 8);
        assert_eq!(dst[0], 138);
        assert_eq!(dst[1], 0); // clamped from -72
        assert_eq!(dst[2], 255); // clamped from 328
        assert_eq!(dst[3], 128);
    }

    /// **End-to-end check for the fixture's luma block**: PLANAR with no
    /// neighbors gives all-128, plus the IDCT residual of all -2, equals
    /// all 0x7E (the reference YUV).
    #[test]
    fn test_fixture_luma_reconstruction() {
        let plane = vec![0u8; 0];
        let avail = ReferenceAvailability::default();
        let (top, left) = build_reference_samples(&plane, 0, 0, 0, 0, 0, 4, 8, avail, None);
        let mut block = vec![0u8; 256];
        predict_planar(&mut block, 16, &top, &left, 4, 8);
        let residual = vec![-2i16; 256];
        add_residual(&mut block, 16, &residual, 4, 8);
        assert!(
            block.iter().all(|&p| p == 0x7E),
            "expected all 0x7E (= 126), got first row: {:?}",
            &block[..16]
        );
    }

    /// **End-to-end check for the fixture's chroma blocks**: PLANAR 8×8 with
    /// no neighbors gives all-128, no chroma residual → all 0x80.
    #[test]
    fn test_fixture_chroma_reconstruction() {
        let plane = vec![0u8; 0];
        let avail = ReferenceAvailability::default();
        let (top, left) = build_reference_samples(&plane, 0, 0, 0, 0, 0, 3, 8, avail, None);
        let mut block = vec![0u8; 64];
        predict_planar(&mut block, 8, &top, &left, 3, 8);
        // No chroma residual in our fixture (cbf_cb = cbf_cr = 0).
        assert!(
            block.iter().all(|&p| p == 0x80),
            "expected all 0x80 (= 128), got first row: {:?}",
            &block[..8]
        );
    }

    /// p[x][y] of 8.4.4.2 in the layout of `top` and `left`.
    struct Neighbours<P> {
        top: RefSamples<P>,
        left: RefSamples<P>,
    }

    impl<P: Pixel> Neighbours<P> {
        fn random(random: &mut Random, bit_depth: u8, step: u32) -> Self {
            let max = 1u32 << bit_depth;
            let start = random.below(max) as i32;
            let mut line = |_| {
                let mut value = start;
                [(); MAX_REF_LEN].map(|()| {
                    let sample = P::from_i32_clamped(value, bit_depth);
                    value = sample.to_i32() + random.between(-(step as i32), step as i32);
                    sample
                })
            };
            let [top, left] = [0, 1].map(&mut line);
            Self { top, left }
        }

        fn p(&self, x: i32, y: i32) -> i32 {
            if y == -1 {
                self.top[(x + 1) as usize].to_i32()
            } else {
                assert_eq!(x, -1);
                self.left[(y + 1) as usize].to_i32()
            }
        }
    }

    /// 8.4.4.2.6 as it is written there: predSamples[x][y].
    fn angular_by_the_standard(
        p: &dyn Fn(i32, i32) -> i32,
        n_tbs: i32,
        mode: i32,
        filter: bool,
        bit_depth: u8,
    ) -> Vec<Vec<i32>> {
        let angles = [
            32, 26, 21, 17, 13, 9, 5, 2, 0, -2, -5, -9, -13, -17, -21, -26, -32, -26, -21, -17,
            -13, -9, -5, -2, 0, 2, 5, 9, 13, 17, 21, 26, 32,
        ];
        let angle = angles[mode as usize - 2];
        // Table 8-6 has 8192 / intraPredAngle, rounded.
        let inv_angle = if angle < 0 {
            (8192 * 2 - angle) / (2 * angle)
        } else {
            0
        };
        let clip = |v: i32| v.clamp(0, (1 << bit_depth) - 1);
        let vertical = mode >= 18;
        // p with x and y swapped for the horizontal modes, whose text is the same otherwise.
        let q = |x: i32, y: i32| if vertical { p(x, y) } else { p(y, x) };
        let mut reference = std::collections::BTreeMap::new();
        for x in 0..=n_tbs {
            reference.insert(x, q(-1 + x, -1));
        }
        if angle < 0 {
            if (n_tbs * angle) >> 5 < -1 {
                for x in (n_tbs * angle) >> 5..=-1 {
                    reference.insert(x, q(-1, -1 + ((x * inv_angle + 128) >> 8)));
                }
            }
        } else {
            for x in n_tbs + 1..=2 * n_tbs {
                reference.insert(x, q(-1 + x, -1));
            }
        }
        let n = n_tbs as usize;
        let mut pred = vec![vec![0; n]; n];
        for x in 0..n_tbs {
            for y in 0..n_tbs {
                let i_idx = ((y + 1) * angle) >> 5;
                let i_fact = ((y + 1) * angle) & 31;
                let mut v = if i_fact != 0 {
                    ((32 - i_fact) * reference[&(x + i_idx + 1)]
                        + i_fact * reference[&(x + i_idx + 2)]
                        + 16)
                        >> 5
                } else {
                    reference[&(x + i_idx + 1)]
                };
                if (mode == 26 || mode == 10) && x == 0 && filter && n_tbs < 32 {
                    v = clip(q(x, -1) + ((q(-1, y) - q(-1, -1)) >> 1));
                }
                let (px, py) = if vertical { (x, y) } else { (y, x) };
                pred[px as usize][py as usize] = v;
            }
        }
        pred
    }

    fn check_angular<P: Pixel + PartialEq + std::fmt::Debug>(bit_depth: u8) {
        let mut random = Random::new(u64::from(bit_depth));
        for log2_size in 2..=5u8 {
            let n = 1usize << log2_size;
            let stride = n + 3;
            for mode in 2..=34u8 {
                for round in 0..6 {
                    let step = if round % 2 == 0 { 9 } else { 1 << bit_depth };
                    let refs = Neighbours::<P>::random(&mut random, bit_depth, step);
                    let filter = round < 3;
                    let expected = angular_by_the_standard(
                        &|x, y| refs.p(x, y),
                        n as i32,
                        i32::from(mode),
                        filter,
                        bit_depth,
                    );
                    let guard = P::from_i32_clamped(77, bit_depth);
                    let mut dst = vec![guard; stride * (n - 1) + n];
                    predict_angular(
                        &mut dst, stride, &refs.top, &refs.left, log2_size, mode, filter, bit_depth,
                    );
                    for (i, &sample) in dst.iter().enumerate() {
                        let (x, y) = (i % stride, i / stride);
                        if x < n {
                            assert_eq!(sample.to_i32(), expected[x][y], "mode {mode} {x},{y}");
                        } else {
                            assert_eq!(sample, guard);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn angular_prediction_follows_the_standard() {
        check_angular::<u8>(8);
        check_angular::<u16>(8);
        check_angular::<u16>(10);
        check_angular::<u16>(12);
    }

    /// invAngle of table 8-6 is 8192 / intraPredAngle, rounded. It is the only place where the
    /// tables above could differ from those in the test.
    #[test]
    fn inverse_angles() {
        for (i, inv_angle) in INV_ANGLE.into_iter().enumerate() {
            let angle = f64::from(INTRA_PRED_ANGLE[i + 9]);
            assert_eq!(f64::from(inv_angle), (8192.0 / angle).round(), "{i}");
        }
    }

    /// 8.4.4.2.3 as it is written there. `None` if filterFlag is 0.
    fn filtered_by_the_standard<P: Pixel>(
        p: &Neighbours<P>,
        n_tbs: i32,
        mode: i32,
        strong: bool,
        c_idx: u8,
        chroma_array_type: u32,
        bit_depth: u8,
    ) -> Option<(Vec<i32>, Vec<i32>)> {
        if mode == 1 || n_tbs == 4 || !(c_idx == 0 || chroma_array_type == 3) {
            return None;
        }
        let min_dist_ver_hor = (mode - 26).abs().min((mode - 10).abs());
        let thres = match n_tbs {
            8 => 7,
            16 => 1,
            _ => 0,
        };
        if min_dist_ver_hor <= thres {
            return None;
        }
        let bi_int = strong
            && c_idx == 0
            && n_tbs == 32
            && (p.p(-1, -1) + p.p(n_tbs * 2 - 1, -1) - 2 * p.p(n_tbs - 1, -1)).abs()
                < 1 << (bit_depth - 5)
            && (p.p(-1, -1) + p.p(-1, n_tbs * 2 - 1) - 2 * p.p(-1, n_tbs - 1)).abs()
                < 1 << (bit_depth - 5);
        let last = 2 * n_tbs - 1;
        let side = |p_at: &dyn Fn(i32) -> i32, corner: i32| {
            let mut out = vec![corner];
            for i in 0..last {
                out.push(if bi_int {
                    ((63 - i) * p_at(-1) + (i + 1) * p_at(63) + 32) >> 6
                } else {
                    (p_at(i - 1) + 2 * p_at(i) + p_at(i + 1) + 2) >> 2
                });
            }
            out.push(p_at(last));
            out
        };
        let corner = if bi_int {
            p.p(-1, -1)
        } else {
            (p.p(-1, 0) + 2 * p.p(-1, -1) + p.p(0, -1) + 2) >> 2
        };
        Some((side(&|x| p.p(x, -1), corner), side(&|y| p.p(-1, y), corner)))
    }

    fn check_filter<P: Pixel>(bit_depth: u8) -> (usize, usize) {
        let mut random = Random::new(100 + u64::from(bit_depth));
        let (mut changed, mut strong_blocks) = (0, 0);
        for round in 0..20_000 {
            let log2_size = 2 + random.below(4) as u8;
            let n = 1usize << log2_size;
            let mode = random.below(35) as u8;
            let strong = random.flag();
            let c_idx = random.below(3) as u8;
            let format = 1 + random.below(3);
            let step = [1, 9, 1 << bit_depth][round % 3];
            let mut refs = Neighbours::<P>::random(&mut random, bit_depth, step);
            let before = (refs.top, refs.left);
            let expected = filtered_by_the_standard(
                &refs,
                n as i32,
                i32::from(mode),
                strong,
                c_idx,
                format,
                bit_depth,
            );
            filter_reference_samples(
                &mut refs.top,
                &mut refs.left,
                log2_size,
                mode,
                strong,
                c_idx,
                format,
                bit_depth,
            );
            let values = |line: &RefSamples<P>| -> Vec<i32> {
                line[..=2 * n].iter().map(|p| p.to_i32()).collect()
            };
            match expected {
                Some((top, left)) => {
                    assert_eq!(values(&refs.top), top, "size {n}, mode {mode}, {strong}");
                    assert_eq!(values(&refs.left), left, "size {n}, mode {mode}, {strong}");
                    changed += 1;
                    strong_blocks += usize::from(strong && n == 32 && step == 1);
                }
                None => {
                    assert_eq!(values(&refs.top), values(&before.0));
                    assert_eq!(values(&refs.left), values(&before.1));
                }
            }
        }
        (changed, strong_blocks)
    }

    #[test]
    fn reference_filter_follows_the_standard() {
        for (changed, strong) in [
            check_filter::<u8>(8),
            check_filter::<u16>(10),
            check_filter::<u16>(12),
        ] {
            assert!(changed > 3000 && strong > 50, "{changed} {strong}");
        }
    }

    /// 8.4.4.2.5 by hand. The sum is 1 + 2 + 3 + 4 + 50 + 60 + 70 + 80 = 270, so dcVal is
    /// (270 + 4) >> 3 = 34.
    #[test]
    fn dc_by_hand() {
        let top = [99u8, 1, 2, 3, 4, 200, 200, 200, 200];
        let left = [99u8, 50, 60, 70, 80, 200, 200, 200, 200];
        let mut dst = [7u8; 5 * 3 + 4];
        predict_dc(&mut dst, 5, &top, &left, 2, false, 8);
        let plain = [34, 34, 34, 34, 7];
        assert_eq!(dst[..], [plain; 4].concat()[..19]);
        predict_dc(&mut dst, 5, &top, &left, 2, true, 8);
        let smoothed = [
            // (50 + 68 + 1 + 2) >> 2, then (2 + 102 + 2) >> 2, ...
            [30, 26, 26, 27, 7],
            // (60 + 102 + 2) >> 2
            [41, 34, 34, 34, 7],
            [43, 34, 34, 34, 7],
            [46, 34, 34, 34, 7],
        ];
        assert_eq!(dst[..], smoothed.concat()[..19]);
    }

    fn check_dc<P: Pixel + PartialEq + std::fmt::Debug>(bit_depth: u8) {
        let mut random = Random::new(u64::from(bit_depth));
        let max = (1u32 << bit_depth) - 1;
        for round in 0..400 {
            let log2_size = 2 + round % 4;
            let size = 1usize << log2_size;
            let edge_filter = random.flag();
            // Every tenth time all neighbours are as large as they can be.
            let step = if round % 10 == 0 {
                0
            } else {
                1 << (bit_depth - 4)
            };
            let mut p = Neighbours::<P>::random(&mut random, bit_depth, step.max(1));
            if step == 0 {
                p.top.fill(P::from_i32_clamped(max as i32, bit_depth));
                p.left.fill(P::from_i32_clamped(max as i32, bit_depth));
            }
            let stride = size + random.below(9) as usize;
            let untouched = P::from_i32_clamped(random.below(max + 1) as i32, bit_depth);
            let mut dst = vec![untouched; (size - 1) * stride + size];
            predict_dc(
                &mut dst,
                stride,
                &p.top,
                &p.left,
                log2_size as u8,
                edge_filter,
                bit_depth,
            );

            let n = size as i32;
            let sum: i32 = (0..n).map(|i| p.p(i, -1) + p.p(-1, i)).sum();
            let dc_val = (sum + n) / (2 * n);
            for (at, sample) in dst.iter().enumerate() {
                let (x, y) = ((at % stride) as i32, (at / stride) as i32);
                let expected = match (x, y) {
                    _ if x >= n => untouched.to_i32(),
                    _ if !edge_filter || n == 32 => dc_val,
                    (0, 0) => (p.p(-1, 0) + 2 * dc_val + p.p(0, -1) + 2) >> 2,
                    (_, 0) => (p.p(x, -1) + 3 * dc_val + 2) >> 2,
                    (0, _) => (p.p(-1, y) + 3 * dc_val + 2) >> 2,
                    _ => dc_val,
                };
                assert_eq!(sample.to_i32(), expected, "{n}x{n} at {x},{y}");
            }
        }
    }

    #[test]
    fn dc_prediction_follows_the_standard() {
        check_dc::<u8>(8);
        check_dc::<u16>(10);
        check_dc::<u16>(12);
    }
}
