//! HEVC inverse integer transforms (spec 8.6.4.2).
//!
//! The inverse DCT of 4x4 to 32x32, the 4x4 DST of intra luma blocks, and a
//! short way for blocks with nothing but a DC coefficient.
//!
//! All transforms operate in-place on a `&mut [i16]` of length `N*N`, in
//! two passes, first vertical, then horizontal.

/// transMatrix (spec 8.6.4.2): row `k` has the weights of coefficient `k` of
/// the 32-point transform. The `N`-point one has the first `N` columns of the
/// rows `0, 32 / N, 2 * 32 / N, ...`.
#[rustfmt::skip]
const TRANSFORM: [[i8; 32]; 32] = [
    [ 64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,
      64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64,  64],
    [ 90,  90,  88,  85,  82,  78,  73,  67,  61,  54,  46,  38,  31,  22,  13,   4,
      -4, -13, -22, -31, -38, -46, -54, -61, -67, -73, -78, -82, -85, -88, -90, -90],
    [ 90,  87,  80,  70,  57,  43,  25,   9,  -9, -25, -43, -57, -70, -80, -87, -90,
     -90, -87, -80, -70, -57, -43, -25,  -9,   9,  25,  43,  57,  70,  80,  87,  90],
    [ 90,  82,  67,  46,  22,  -4, -31, -54, -73, -85, -90, -88, -78, -61, -38, -13,
      13,  38,  61,  78,  88,  90,  85,  73,  54,  31,   4, -22, -46, -67, -82, -90],
    [ 89,  75,  50,  18, -18, -50, -75, -89, -89, -75, -50, -18,  18,  50,  75,  89,
      89,  75,  50,  18, -18, -50, -75, -89, -89, -75, -50, -18,  18,  50,  75,  89],
    [ 88,  67,  31, -13, -54, -82, -90, -78, -46,  -4,  38,  73,  90,  85,  61,  22,
     -22, -61, -85, -90, -73, -38,   4,  46,  78,  90,  82,  54,  13, -31, -67, -88],
    [ 87,  57,   9, -43, -80, -90, -70, -25,  25,  70,  90,  80,  43,  -9, -57, -87,
     -87, -57,  -9,  43,  80,  90,  70,  25, -25, -70, -90, -80, -43,   9,  57,  87],
    [ 85,  46, -13, -67, -90, -73, -22,  38,  82,  88,  54,  -4, -61, -90, -78, -31,
      31,  78,  90,  61,   4, -54, -88, -82, -38,  22,  73,  90,  67,  13, -46, -85],
    [ 83,  36, -36, -83, -83, -36,  36,  83,  83,  36, -36, -83, -83, -36,  36,  83,
      83,  36, -36, -83, -83, -36,  36,  83,  83,  36, -36, -83, -83, -36,  36,  83],
    [ 82,  22, -54, -90, -61,  13,  78,  85,  31, -46, -90, -67,   4,  73,  88,  38,
     -38, -88, -73,  -4,  67,  90,  46, -31, -85, -78, -13,  61,  90,  54, -22, -82],
    [ 80,   9, -70, -87, -25,  57,  90,  43, -43, -90, -57,  25,  87,  70,  -9, -80,
     -80,  -9,  70,  87,  25, -57, -90, -43,  43,  90,  57, -25, -87, -70,   9,  80],
    [ 78,  -4, -82, -73,  13,  85,  67, -22, -88, -61,  31,  90,  54, -38, -90, -46,
      46,  90,  38, -54, -90, -31,  61,  88,  22, -67, -85, -13,  73,  82,   4, -78],
    [ 75, -18, -89, -50,  50,  89,  18, -75, -75,  18,  89,  50, -50, -89, -18,  75,
      75, -18, -89, -50,  50,  89,  18, -75, -75,  18,  89,  50, -50, -89, -18,  75],
    [ 73, -31, -90, -22,  78,  67, -38, -90, -13,  82,  61, -46, -88,  -4,  85,  54,
     -54, -85,   4,  88,  46, -61, -82,  13,  90,  38, -67, -78,  22,  90,  31, -73],
    [ 70, -43, -87,   9,  90,  25, -80, -57,  57,  80, -25, -90,  -9,  87,  43, -70,
     -70,  43,  87,  -9, -90, -25,  80,  57, -57, -80,  25,  90,   9, -87, -43,  70],
    [ 67, -54, -78,  38,  85, -22, -90,   4,  90,  13, -88, -31,  82,  46, -73, -61,
      61,  73, -46, -82,  31,  88, -13, -90,  -4,  90,  22, -85, -38,  78,  54, -67],
    [ 64, -64, -64,  64,  64, -64, -64,  64,  64, -64, -64,  64,  64, -64, -64,  64,
      64, -64, -64,  64,  64, -64, -64,  64,  64, -64, -64,  64,  64, -64, -64,  64],
    [ 61, -73, -46,  82,  31, -88, -13,  90,  -4, -90,  22,  85, -38, -78,  54,  67,
     -67, -54,  78,  38, -85, -22,  90,   4, -90,  13,  88, -31, -82,  46,  73, -61],
    [ 57, -80, -25,  90,  -9, -87,  43,  70, -70, -43,  87,   9, -90,  25,  80, -57,
     -57,  80,  25, -90,   9,  87, -43, -70,  70,  43, -87,  -9,  90, -25, -80,  57],
    [ 54, -85,  -4,  88, -46, -61,  82,  13, -90,  38,  67, -78, -22,  90, -31, -73,
      73,  31, -90,  22,  78, -67, -38,  90, -13, -82,  61,  46, -88,   4,  85, -54],
    [ 50, -89,  18,  75, -75, -18,  89, -50, -50,  89, -18, -75,  75,  18, -89,  50,
      50, -89,  18,  75, -75, -18,  89, -50, -50,  89, -18, -75,  75,  18, -89,  50],
    [ 46, -90,  38,  54, -90,  31,  61, -88,  22,  67, -85,  13,  73, -82,   4,  78,
     -78,  -4,  82, -73, -13,  85, -67, -22,  88, -61, -31,  90, -54, -38,  90, -46],
    [ 43, -90,  57,  25, -87,  70,   9, -80,  80,  -9, -70,  87, -25, -57,  90, -43,
     -43,  90, -57, -25,  87, -70,  -9,  80, -80,   9,  70, -87,  25,  57, -90,  43],
    [ 38, -88,  73,  -4, -67,  90, -46, -31,  85, -78,  13,  61, -90,  54,  22, -82,
      82, -22, -54,  90, -61, -13,  78, -85,  31,  46, -90,  67,   4, -73,  88, -38],
    [ 36, -83,  83, -36, -36,  83, -83,  36,  36, -83,  83, -36, -36,  83, -83,  36,
      36, -83,  83, -36, -36,  83, -83,  36,  36, -83,  83, -36, -36,  83, -83,  36],
    [ 31, -78,  90, -61,   4,  54, -88,  82, -38, -22,  73, -90,  67, -13, -46,  85,
     -85,  46,  13, -67,  90, -73,  22,  38, -82,  88, -54,  -4,  61, -90,  78, -31],
    [ 25, -70,  90, -80,  43,   9, -57,  87, -87,  57,  -9, -43,  80, -90,  70, -25,
     -25,  70, -90,  80, -43,  -9,  57, -87,  87, -57,   9,  43, -80,  90, -70,  25],
    [ 22, -61,  85, -90,  73, -38,  -4,  46, -78,  90, -82,  54, -13, -31,  67, -88,
      88, -67,  31,  13, -54,  82, -90,  78, -46,   4,  38, -73,  90, -85,  61, -22],
    [ 18, -50,  75, -89,  89, -75,  50, -18, -18,  50, -75,  89, -89,  75, -50,  18,
      18, -50,  75, -89,  89, -75,  50, -18, -18,  50, -75,  89, -89,  75, -50,  18],
    [ 13, -38,  61, -78,  88, -90,  85, -73,  54, -31,   4,  22, -46,  67, -82,  90,
     -90,  82, -67,  46, -22,  -4,  31, -54,  73, -85,  90, -88,  78, -61,  38, -13],
    [  9, -25,  43, -57,  70, -80,  87, -90,  90, -87,  80, -70,  57, -43,  25,  -9,
      -9,  25, -43,  57, -70,  80, -87,  90, -90,  87, -80,  70, -57,  43, -25,   9],
    [  4, -13,  22, -31,  38, -46,  54, -61,  67, -73,  78, -82,  85, -88,  90, -90,
      90, -90,  88, -85,  82, -78,  73, -67,  61, -54,  46, -38,  31, -22,  13,  -4],
];

#[inline]
fn clip_i16(v: i32) -> i16 {
    v.clamp(-32768, 32767) as i16
}

/// transMatrix for trType 1 (8.6.4.2), the DST. Row `k` has the weights of
/// coefficient `k`.
#[rustfmt::skip]
const DST: [[i32; 4]; 4] = [
    [29,  55,  74,  84],
    [74,  74,   0, -74],
    [84, -29, -74,  55],
    [55, -84,  74, -29],
];

/// One-dimensional inverse transform of `inp.len()` (4, 8, 16 or 32) values
/// into as many of `out` (8.6.4.2): sum of `transMatrix[k][i] * inp[k]`,
/// without any rounding or clipping. `dst_4x4`: 4 values, with the matrix of the
/// DST (`inverse_dst_1d`) in place of the DCT's.
///
/// For `inverse_transform_ext` only, so that it may be slow. Its inputs have up
/// to 19 bits with sign; sums then fit in 32 bits.
fn inverse_transform_1d(dst_4x4: bool, out: &mut [i32], inp: &[i32]) {
    let step = 32 / inp.len();
    for (i, y) in out.iter_mut().enumerate() {
        let products = inp.iter().enumerate().map(|(k, &x)| {
            x * match dst_4x4 {
                true => DST[k][i],
                false => i32::from(TRANSFORM[k * step][i]),
            }
        });
        *y = products.sum();
    }
}

/// One-dimensional inverse DST of 4 values (8.6.4.2, trType 1), without rounding
/// or clipping.
fn inverse_dst_1d(out: &mut [i32; 4], inp: &[i32; 4]) {
    for (i, y) in out.iter_mut().enumerate() {
        *y = (0..4).map(|k| DST[k][i] * inp[k]).sum();
    }
}

/// Two-pass inverse DCT of a 4x4 block in place (8.6.4.2): columns, rounding
/// shift by 7, clip to 16 bits, then rows, and the rounding shift by
/// bdShift = 20 - `bit_depth` of 8.6.2. Same result as the kernels below give
/// for larger blocks. Much used: speed matters.
fn inverse_dct_4x4(coeffs: &mut [i16], bit_depth: u32) {
    /// Four transforms at once, one in each lane. Their inputs and outputs are
    /// the rows.
    #[inline(always)]
    fn pass(x: [[i32; 4]; 4], shift: u32) -> [[i32; 4]; 4] {
        const M: [[i32; 2]; 4] = half_matrix::<4, 2>();
        let mut y = [[0; 4]; 4];
        for i in 0..2 {
            for lane in 0..4 {
                // Rows 0 and 2 of the matrix are symmetric, 1 and 3 antisymmetric.
                let even = M[0][i] * x[0][lane] + M[2][i] * x[2][lane];
                let odd = M[1][i] * x[1][lane] + M[3][i] * x[3][lane];
                let round = 1 << (shift - 1);
                y[i][lane] = ((even + odd + round) >> shift).clamp(-32768, 32767);
                y[3 - i][lane] = ((even - odd + round) >> shift).clamp(-32768, 32767);
            }
        }
        y
    }
    let turned = |x: [[i32; 4]; 4]| std::array::from_fn(|i| x.map(|row| row[i]));
    let rows = std::array::from_fn(|y| std::array::from_fn(|x| i32::from(coeffs[4 * y + x])));
    let columns = turned(pass(rows, 7));
    let residual: [[i32; 4]; 4] = turned(pass(columns, 20 - bit_depth.min(19)));
    for (out, value) in coeffs.iter_mut().zip(residual.into_iter().flatten()) {
        *out = value as i16;
    }
}

/// Inverse DCT of a block of `1 << log2_size` samples a side whose only
/// coefficient other than 0 is the first: all samples get the same value, which
/// must be what the two passes with both of their roundings and the clipping
/// give. Much used.
fn inverse_dct_dc_only(coeffs: &mut [i16], log2_size: u8, bit_depth: u32) {
    // The weights of coefficient 0 are 64 everywhere.
    let column = i32::from(clip_i16((64 * i32::from(coeffs[0]) + 64) >> 7));
    let shift = 20 - bit_depth.min(19);
    let value = clip_i16((64 * column + (1 << (shift - 1))) >> shift);
    coeffs[..1 << (2 * log2_size)].fill(value);
}

// ---- Zero-skipping inverse DCT (8x8 to 32x32) -------------------------------

/// The left half of the `N`-point inverse transform matrix:
/// `m[k][i] = TRANSFORM[k * 32 / N][i]`, the weight of input `k` in output
/// `i < N / 2`. Output `N - 1 - i` has the same weights for even `k` and
/// negated ones for odd `k` (the DCT's even/odd symmetry).
const fn half_matrix<const N: usize, const H: usize>() -> [[i32; H]; N] {
    let mut m = [[0i32; H]; N];
    let mut k = 0;
    while k < N {
        let mut i = 0;
        while i < H {
            m[k][i] = TRANSFORM[k * (32 / N)][i] as i32;
            i += 1;
        }
        k += 1;
    }
    m
}

const HALF_8: [[i32; 4]; 8] = half_matrix::<8, 4>();
const HALF_16: [[i32; 8]; 16] = half_matrix::<16, 8>();
const HALF_32: [[i32; 16]; 32] = half_matrix::<32, 16>();

/// Two-pass inverse DCT as even/odd matrix products that skip the zero
/// rows and columns outside the coded region (`nz_cols` x `nz_rows`). The
/// result is that of the whole matrix product: the 1-D transform is exact
/// integer arithmetic either way, and rounding and clipping happen at the
/// same points.
///
/// Both passes run in fixed-width lanes LLVM vectorises: the column pass
/// over 8 adjacent columns at a time (rows of the block are contiguous),
/// the row pass over the `N / 2` outputs of each half of a row.
macro_rules! impl_inverse_dct {
    ($fn_name:ident, $n:expr, $h:expr, $m:ident) => {
        // Not inlined: three large kernels would bloat the dispatch.
        #[inline(never)]
        fn $fn_name(coeffs: &mut [i16], bit_depth: u32, nz_cols: usize, nz_rows: usize) {
            const N: usize = $n;
            const H: usize = $h;
            const L: usize = 8;
            let coeffs: &mut [i16; N * N] = (&mut coeffs[..N * N]).try_into().unwrap();
            let (nz_cols, nz_rows) = (nz_cols.clamp(1, N), nz_rows.clamp(1, N));

            // Pass 1: vertical. Columns at or past nz_cols are zero in and
            // out, so only the chunks covering 0..nz_cols run.
            for c0 in (0..nz_cols).step_by(L) {
                let mut inp = [[0i32; L]; N];
                for (k, row) in inp.iter_mut().enumerate().take(nz_rows) {
                    for (l, v) in row.iter_mut().enumerate() {
                        *v = coeffs[k * N + c0 + l] as i32;
                    }
                }
                for i in 0..H {
                    let (mut e, mut o) = ([0i32; L], [0i32; L]);
                    for k in (0..nz_rows).step_by(2) {
                        let (we, wo) = ($m[k][i], $m[k + 1][i]);
                        let (re, ro) = (&inp[k], &inp[k + 1]);
                        for l in 0..L {
                            e[l] += we * re[l];
                            o[l] += wo * ro[l];
                        }
                    }
                    for l in 0..L {
                        coeffs[i * N + c0 + l] = clip_i16((e[l] + o[l] + 64) >> 7);
                        coeffs[(N - 1 - i) * N + c0 + l] = clip_i16((e[l] - o[l] + 64) >> 7);
                    }
                }
            }

            // Pass 2: horizontal, every row; inputs past nz_cols are zero.
            let shift = 20u32.saturating_sub(bit_depth);
            let add = 1i32 << (shift.max(1) - 1);
            for row in coeffs.chunks_exact_mut(N) {
                let (mut e, mut o) = ([0i32; H], [0i32; H]);
                for k in (0..nz_cols).step_by(2) {
                    let (ce, co) = (row[k] as i32, row[k + 1] as i32);
                    let (me, mo) = (&$m[k], &$m[k + 1]);
                    for j in 0..H {
                        e[j] += me[j] * ce;
                        o[j] += mo[j] * co;
                    }
                }
                for j in 0..H {
                    row[j] = clip_i16((e[j] + o[j] + add) >> shift);
                    row[N - 1 - j] = clip_i16((e[j] - o[j] + add) >> shift);
                }
            }
        }
    };
}

impl_inverse_dct!(inverse_dct_8x8, 8, 4, HALF_8);
impl_inverse_dct!(inverse_dct_16x16, 16, 8, HALF_16);
impl_inverse_dct!(inverse_dct_32x32, 32, 16, HALF_32);

// ---- 4x4 luma intra DST ------------------------------------------------------

/// The inverse DST in place (8.6.4.2, trType 1): d to e to g for the columns, then
/// g to r for the rows.
pub fn inverse_dst_4x4(coeffs: &mut [i16], bit_depth: u32) {
    // The first stage: columns
    for x in 0..4 {
        let d = [
            coeffs[x] as i32,
            coeffs[4 + x] as i32,
            coeffs[8 + x] as i32,
            coeffs[12 + x] as i32,
        ];
        let mut e = [0i32; 4];
        inverse_dst_1d(&mut e, &d);
        let first_shift = 7u32;
        let rounding = 1i32 << (first_shift - 1);
        for y in 0..4 {
            coeffs[y * 4 + x] = clip_i16((e[y] + rounding) >> first_shift);
        }
    }
    // The second stage: rows
    for y in 0..4 {
        let g = [
            coeffs[y * 4] as i32,
            coeffs[y * 4 + 1] as i32,
            coeffs[y * 4 + 2] as i32,
            coeffs[y * 4 + 3] as i32,
        ];
        let mut r = [0i32; 4];
        inverse_dst_1d(&mut r, &g);
        let bd_shift = 20u32.saturating_sub(bit_depth);
        let rounding = 1i32 << (bd_shift.max(1) - 1);
        for x in 0..4 {
            coeffs[y * 4 + x] = clip_i16((r[x] + rounding) >> bd_shift);
        }
    }
}

// ---- Extended precision -----------------------------------------------------

/// Inverse transform with extended_precision_processing_flag (spec 8.6.4.2):
/// coefficients may exceed 16 bits (`|c| <= 1 << log2_range`), the
/// intermediate after the first stage is clipped to that range, and the
/// second-stage shift is `log2_range + 5 - BitDepth` (`20 - BitDepth`
/// when the range is 15). Returns the residual.
pub fn inverse_transform_ext(
    coeffs: &[i32],
    log2_size: u8,
    bit_depth: u32,
    log2_range: u32,
    dst_4x4: bool,
) -> Vec<i16> {
    let n = 1usize << log2_size;
    let (min, max) = (-(1i64 << log2_range), (1i64 << log2_range) - 1);
    let mut tmp = vec![0i32; n * n];
    let (mut col_in, mut col_out) = (vec![0i32; n], vec![0i32; n]);
    for col in 0..n {
        for row in 0..n {
            col_in[row] = coeffs[row * n + col];
        }
        inverse_transform_1d(dst_4x4, &mut col_out, &col_in);
        for row in 0..n {
            tmp[row * n + col] = ((col_out[row] as i64 + 64) >> 7).clamp(min, max) as i32;
        }
    }
    let shift = log2_range + 5 - bit_depth;
    let add = 1i64 << (shift - 1);
    let mut out = vec![0i16; n * n];
    let mut row_out = vec![0i32; n];
    for row in 0..n {
        inverse_transform_1d(dst_4x4, &mut row_out, &tmp[row * n..(row + 1) * n]);
        for col in 0..n {
            out[row * n + col] = ((row_out[col] as i64 + add) >> shift).clamp(-32768, 32767) as i16;
        }
    }
    out
}

// ---- Top-level dispatch -----------------------------------------------------

/// The transformation process for scaled transform coefficients (8.6.4.2) on one block,
/// in place: scaled coefficients in, residual samples out (after both stages, with bdShift
/// `20 - bit_depth`). For blocks without transform skip, bypass and extended precision
/// (`inverse_transform_ext` is for that).
///
/// - `coeffs`: `1 << (2 * log2_size)` values in raster order. `log2_size` is 2 to 5.
/// - `is_luma_intra_4x4`: a 4x4 luma block of an intra coding unit, which has the DST
///   (trType 1). All others have the DCT.
/// - `last_sig_x`, `last_sig_y`: LastSignificantCoeffX and LastSignificantCoeffY, after the
///   swap for the vertical scan. With other scans than the diagonal one, coefficients
///   can lie further right or down than that.
/// - `(nz_cols, nz_rows)`: all coefficients outside of the first `nz_cols` columns and
///   `nz_rows` rows are 0. Both are multiples of 4, from 4 to the size of the block.
/// - Damaged streams: any coefficients with 16 bits. Every kernel here takes them.
///
/// The kernels: `inverse_dst_4x4`, `inverse_dct_4x4`, `inverse_dct_8x8`,
/// `inverse_dct_16x16`, `inverse_dct_32x32`, and `inverse_dct_dc_only`, which is much
/// faster and gives the same as the others when no coefficient but the first can be other
/// than 0. It isn't for the DST.
///
/// Much used: speed matters. The parameters may change; `reconstruction.rs` calls this.
pub fn apply_inverse_transform(
    coeffs: &mut [i16],
    log2_size: u8,
    last_sig_x: u32,
    last_sig_y: u32,
    (nz_cols, nz_rows): (u8, u8),
    bit_depth: u32,
    is_luma_intra_4x4: bool,
) {
    if is_luma_intra_4x4 {
        return inverse_dst_4x4(coeffs, bit_depth);
    }
    // Every scan starts with the first coefficient. If that is the last one, too, it is alone.
    if (last_sig_x, last_sig_y) == (0, 0) {
        return inverse_dct_dc_only(coeffs, log2_size, bit_depth);
    }
    let (nz_cols, nz_rows) = (usize::from(nz_cols), usize::from(nz_rows));
    match log2_size {
        2 => inverse_dct_4x4(coeffs, bit_depth),
        3 => inverse_dct_8x8(coeffs, bit_depth, nz_cols, nz_rows),
        4 => inverse_dct_16x16(coeffs, bit_depth, nz_cols, nz_rows),
        _ => inverse_dct_32x32(coeffs, bit_depth, nz_cols, nz_rows),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The zero-skipping kernels give what the plain transform gives, for
    /// random coefficients confined to random coefficient-group bounds, at
    /// every bit depth (including values that clip).
    #[test]
    fn skip_transforms_match_plain_transform() {
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut rnd = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        type Kernel = fn(&mut [i16], u32, usize, usize);
        let cases: [(usize, Kernel); 3] = [
            (8, inverse_dct_8x8),
            (16, inverse_dct_16x16),
            (32, inverse_dct_32x32),
        ];
        for (n, skip) in cases {
            for iter in 0..400 {
                let cols = 4 * (1 + rnd() as usize % (n / 4));
                let rows = 4 * (1 + rnd() as usize % (n / 4));
                let mut block = vec![0i16; n * n];
                for y in 0..rows {
                    for x in 0..cols {
                        if rnd() % 3 == 0 {
                            // Mostly small levels, sometimes full range.
                            block[y * n + x] = if iter % 4 == 0 {
                                rnd() as i16
                            } else {
                                (rnd() % 512) as i16 - 256
                            };
                        }
                    }
                }
                for bd in [8, 10, 12] {
                    let wide: Vec<i32> = block.iter().map(|&c| c as i32).collect();
                    let log2_size = n.trailing_zeros() as u8;
                    let a = inverse_transform_ext(&wide, log2_size, bd, 15, false);
                    let mut b = block.clone();
                    skip(&mut b, bd, cols, rows);
                    assert_eq!(a, b, "{n}x{n} bounds {cols}x{rows} bit depth {bd}");
                }
            }
        }
    }

    /// Pure DC input → pure DC output.
    #[test]
    fn test_dct_dc_only_16x16_negative() {
        // From our fixture: dequantized DC = -204, expect -2 per pixel.
        let mut coeffs = vec![0i16; 256];
        coeffs[0] = -204;
        inverse_dct_dc_only(&mut coeffs, 4, 8);
        assert!(coeffs.iter().all(|&c| c == -2));
    }

    /// For a block with only a DC coefficient the short way gives what the
    /// whole transform gives, with any value, in every size and bit depth.
    #[test]
    fn test_dct_dc_only_matches_whole_transform() {
        for log2_size in 2..=5 {
            let n = 1usize << (2 * log2_size);
            for bit_depth in [8, 10, 12] {
                for dc in (i16::MIN..=i16::MAX)
                    .step_by(97)
                    .chain([-1, 0, 1, i16::MAX])
                {
                    let mut short = vec![0i16; n];
                    short[0] = dc;
                    let wide: Vec<i32> = short.iter().map(|&c| c as i32).collect();
                    inverse_dct_dc_only(&mut short, log2_size, bit_depth);
                    let whole = inverse_transform_ext(&wide, log2_size, bit_depth, 15, false);
                    assert_eq!(short, whole, "{dc}, size {log2_size}, {bit_depth} bits");
                }
            }
        }
    }

    /// The 4x4 DCT gives what the plain transform gives.
    #[test]
    fn test_dct_4x4_matches_plain_transform() {
        let mut seed = 1u32;
        for round in 0..1000 {
            let mut block = [0i16; 16];
            for c in &mut block {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                let v = (seed >> 16) as i16;
                *c = if round % 4 == 0 { v } else { v % 256 };
            }
            let wide: Vec<i32> = block.iter().map(|&c| c as i32).collect();
            for bit_depth in [8, 10, 12] {
                let mut fast = block;
                inverse_dct_4x4(&mut fast, bit_depth);
                let plain = inverse_transform_ext(&wide, 2, bit_depth, 15, false);
                assert_eq!(fast[..], plain[..], "{bit_depth} bits");
            }
        }
    }

    /// Verify 4x4 DST against direct matrix multiplication.
    /// The HEVC 4x4 DST matrix (spec 8.6.4.2) is:
    ///   { 29, 55, 74, 84 }
    ///   { 74, 74,  0,-74 }
    ///   { 84,-29,-74, 55 }
    ///   { 55,-84, 74,-29 }
    /// The inverse DST: x = M^T * C * M (with appropriate scaling).
    #[test]
    fn test_dst_4x4_matrix_verify() {
        // DST matrix rows
        let m: [[i32; 4]; 4] = [
            [29, 55, 74, 84],
            [74, 74, 0, -74],
            [84, -29, -74, 55],
            [55, -84, 74, -29],
        ];

        // Input: single coefficient at (0,0)
        let input_coeff: i16 = 100;
        let mut coeffs = vec![0i16; 16];
        coeffs[0] = input_coeff;

        // Our DST
        let mut our_result = coeffs.clone();
        inverse_dst_4x4(&mut our_result, 8);

        // Matrix multiplication: inverse = M^T * C * M / (128 * 4096)
        // Actually, the two-pass inverse DST with shifts 7 and 12 is:
        // Pass 1 (cols): tmp[i][j] = (sum_k M[k][i]*C[k][j] + 64) >> 7
        //   (M transposed applied to columns)
        // Pass 2 (rows): out[i][j] = (sum_k M[k][j]*tmp[i][k] + 2048) >> 12
        //   (M transposed applied to rows)
        let mut tmp = [[0i32; 4]; 4];
        for j in 0..4 {
            for i in 0..4 {
                let mut s = 0i32;
                for k in 0..4 {
                    s += m[k][i] * coeffs[k * 4 + j] as i32;
                }
                tmp[i][j] = (s + 64) >> 7;
            }
        }
        let mut expected = vec![0i16; 16];
        for i in 0..4 {
            for j in 0..4 {
                let mut s = 0i32;
                for k in 0..4 {
                    s += m[k][j] * tmp[i][k];
                }
                expected[i * 4 + j] = ((s + 2048) >> 12).clamp(-32768, 32767) as i16;
            }
        }

        assert_eq!(
            our_result, expected,
            "DST output doesn't match matrix multiplication\nOurs: {:?}\nExpected: {:?}",
            our_result, expected
        );

        // Also test with coefficient at (1,2) = row 2, col 1
        let mut coeffs2 = vec![0i16; 16];
        coeffs2[2 * 4 + 1] = 200;
        let mut our_result2 = coeffs2.clone();
        inverse_dst_4x4(&mut our_result2, 8);

        let mut tmp2 = [[0i32; 4]; 4];
        for j in 0..4 {
            for i in 0..4 {
                let mut s = 0i32;
                for k in 0..4 {
                    s += m[k][i] * coeffs2[k * 4 + j] as i32;
                }
                tmp2[i][j] = (s + 64) >> 7;
            }
        }
        let mut expected2 = vec![0i16; 16];
        for i in 0..4 {
            for j in 0..4 {
                let mut s = 0i32;
                for k in 0..4 {
                    s += m[k][j] * tmp2[i][k];
                }
                expected2[i * 4 + j] = ((s + 2048) >> 12).clamp(-32768, 32767) as i16;
            }
        }
        assert_eq!(
            our_result2, expected2,
            "DST non-DC test failed\nOurs: {:?}\nExpected: {:?}",
            our_result2, expected2
        );
    }

    /// Every block gets the transform that 8.6.4.2 gives it, wherever its coefficients are and
    /// whatever they are.
    #[test]
    fn each_block_gets_its_transform() {
        use crate::hevc::decode::test_support::Random;
        let mut random = Random::new(3);
        for round in 0..6000u32 {
            let log2_size = (2 + round % 4) as u8;
            let n = 1usize << log2_size;
            let is_dst = log2_size == 2 && random.flag();
            let bit_depth = [8, 10, 12][random.below(3) as usize];
            // The last coefficient by its scan, and the 4x4 blocks with coefficients. With the
            // horizontal and the vertical scan they go on to the right of it, or below.
            let last = [random.below(n as u32), random.below(n as u32)];
            let last = if random.below(4) == 0 { [0, 0] } else { last };
            let alone = last == [0, 0];
            let bound = |random: &mut Random, last: u32| {
                let least = last as i32 / 4 + 1;
                let most = if alone { 1 } else { n as i32 / 4 };
                4 * random.between(least, most) as usize
            };
            let bounds = last.map(|last| bound(&mut random, last));
            let mut block = vec![0i16; n * n];
            for y in 0..bounds[1] {
                for x in 0..bounds[0] {
                    if random.below(3) == 0 && (!alone || (x, y) == (0, 0)) {
                        block[y * n + x] = match random.below(4) {
                            0 => [i16::MIN, i16::MAX][random.below(2) as usize],
                            1 => random.between(-32768, 32767) as i16,
                            _ => random.between(-300, 300) as i16,
                        };
                    }
                }
            }
            let wide: Vec<i32> = block.iter().map(|&c| i32::from(c)).collect();
            let expected = inverse_transform_ext(&wide, log2_size, bit_depth, 15, is_dst);
            apply_inverse_transform(
                &mut block,
                log2_size,
                last[0],
                last[1],
                (bounds[0] as u8, bounds[1] as u8),
                bit_depth,
                is_dst,
            );
            assert_eq!(block, expected, "{n}x{n}, last {last:?}, DST {is_dst}");
        }
    }

    /// One coefficient by hand. DST, d[ 0 ][ 0 ] = 64: the column is (64 * 29 + 64) >> 7 = 15,
    /// 28, 37 and 42, and the first row (15 * 29 + 2048) >> 12 = 0 and so on. DCT: 32 everywhere,
    /// and (64 * 32 + 2048) >> 12 = 1.
    #[test]
    fn transform_types_by_hand() {
        let transformed = |is_dst: bool| {
            let mut block = [0i16; 16];
            block[0] = 64;
            apply_inverse_transform(&mut block, 2, 0, 0, (4, 4), 8, is_dst);
            block
        };
        assert_eq!(transformed(false), [1; 16]);
        // 28 * 55 = 1540, 28 * 74 = 2072 is the first of more than 2048 in this row.
        let expected = [0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1];
        assert_eq!(transformed(true), expected);
    }
}
