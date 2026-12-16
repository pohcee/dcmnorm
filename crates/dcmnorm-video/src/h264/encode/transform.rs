//! Transforms, quantisation and their inverses (8.5), for residuals of 8-bit samples.
//!
//! Blocks are in rows of samples or coefficients; levels are in scan order.

use crate::h264::decode::tables::{
    DEQUANT_8X8_POS_CAT, LEVEL_SCALE, LEVEL_SCALE_8X8, ZIGZAG_4X4, ZIGZAG_8X8_CABAC,
};

/// Where each level of a 4x4 block goes.
pub(super) const SCAN_4X4: [u8; 16] = {
    let mut scan = [0; 16];
    let mut i = 0;
    while i < 16 {
        scan[i] = (ZIGZAG_4X4[i].0 * 4 + ZIGZAG_4X4[i].1) as u8;
        i += 1;
    }
    scan
};

pub(super) const SCAN_8X8: [u8; 64] = {
    let mut scan = [0; 64];
    let mut i = 0;
    while i < 64 {
        scan[i] = ZIGZAG_8X8_CABAC[i] as u8;
        i += 1;
    }
    scan
};

/// Factors for one quantiser, by position in the block. A coefficient times `up` is its level times
/// 2^`SHIFT`, and a level times `down` is the coefficient that a decoder takes it for (which counts
/// four times as fine in 8x8 blocks).
pub(super) struct Factors<const N: usize> {
    pub(super) up: [i32; N],
    pub(super) down: [i32; N],
}

/// The factors `up` have this many bits after the point.
pub(super) const SHIFT: u32 = 15;

pub(super) struct Quantiser {
    pub(super) small: Factors<16>,
    pub(super) large: Factors<64>,
}

/// Dividing the transformed coefficient by the product of these gives the residual its size back:
/// the length of a row of the transform times that of the inverse one. Fractions, 4x4 then 8x8.
const LENGTH_4: [u64; 4] = [4, 5, 4, 5];
/// In 1/32.
const LENGTH_8: [u64; 8] = [256, 289, 160, 289, 256, 289, 160, 289];

impl Quantiser {
    pub(super) fn new(qp: i32) -> Self {
        let (by, rest) = (qp as u32 / 6, qp as usize % 6);
        let mut small = Factors {
            up: [0; 16],
            down: [0; 16],
        };
        for i in 0..16 {
            let (y, x) = (i / 4, i % 4);
            let scale = LEVEL_SCALE[rest][(y & 1) + (x & 1)] as u64;
            // The inverse transform divides by 64.
            let divisor = LENGTH_4[y] * LENGTH_4[x] * scale;
            small.up[i] = rounded(64 << SHIFT, divisor, by);
            small.down[i] = (scale as i32) << by;
        }
        let mut large = Factors {
            up: [0; 64],
            down: [0; 64],
        };
        for i in 0..64 {
            let (y, x) = (i / 8, i % 8);
            let scale = LEVEL_SCALE_8X8[rest][DEQUANT_8X8_POS_CAT[y % 4 * 4 + x % 4]] as u64;
            let divisor = LENGTH_8[y] * LENGTH_8[x] * scale;
            large.up[i] = rounded((256 * 1024) << SHIFT, divisor, by);
            large.down[i] = (scale as i32) << by;
        }
        Quantiser { small, large }
    }
}

/// `value / divisor / 2^by`, to the nearest.
fn rounded(value: u64, divisor: u64, by: u32) -> i32 {
    let divisor = divisor << by;
    ((value + divisor / 2) / divisor) as i32
}

/// How much is added before the fraction of a level is dropped, in 1/64. Less than half, because
/// smaller levels cost fewer bits.
pub(super) const ROUND_INTRA: i32 = 21;
pub(super) const ROUND_INTER: i32 = 11;

#[inline(always)]
fn forward_4([a, b, c, d]: [i16; 4]) -> [i16; 4] {
    let (p, q, r, s) = (a + d, b + c, b - c, a - d);
    [p + q, 2 * s + r, p - q, s - 2 * r]
}

/// Transforms a 4x4 block.
pub(super) fn forward_4x4(block: &mut [i16; 16]) {
    let mut half = [0; 16];
    for i in 0..4 {
        let row = forward_4([
            block[4 * i],
            block[4 * i + 1],
            block[4 * i + 2],
            block[4 * i + 3],
        ]);
        half[4 * i..4 * i + 4].copy_from_slice(&row);
    }
    for i in 0..4 {
        let column = forward_4([half[i], half[4 + i], half[8 + i], half[12 + i]]);
        for (n, value) in column.into_iter().enumerate() {
            block[4 * n + i] = value;
        }
    }
}

/// Undoes `forward_4x4` for coefficients multiplied by `Factors::down`.
pub(super) fn inverse_4x4(block: &mut [i32; 16]) {
    #[inline(always)]
    fn inverse([a, b, c, d]: [i32; 4]) -> [i32; 4] {
        let (p, q, r, s) = (a + c, a - c, (b >> 1) - d, b + (d >> 1));
        [p + s, q + r, q - r, p - s]
    }
    let mut half = [0; 16];
    for i in 0..4 {
        let row = inverse([
            block[4 * i],
            block[4 * i + 1],
            block[4 * i + 2],
            block[4 * i + 3],
        ]);
        half[4 * i..4 * i + 4].copy_from_slice(&row);
    }
    for i in 0..4 {
        let column = inverse([half[i], half[4 + i], half[8 + i], half[12 + i]]);
        for (n, value) in column.into_iter().enumerate() {
            block[4 * n + i] = (value + 32) >> 6;
        }
    }
}

type Lanes = [i16; 8];

/// One direction of the 8x8 transform, for eight rows or columns side by side: `s[k][i]` is sample k
/// of row i, and the result's `[k][i]` coefficient k.
///
/// The standard defines only the inverse (8.5.13.2). What that makes of a single coefficient k, if it
/// drops no fractions, is row k of this transform's matrix. The squares of each row add up to
/// `LENGTH_8[k]`:
///
/// ```text
/// 0, 4    1     1     1     1        1    -1    -1     1
/// 2, 6    1     1/2  -1/2  -1        1/2  -1     1    -1/2
/// 1, 3   12/8  10/8   6/8   3/8     10/8  -3/8 -12/8  -6/8
/// 5, 7    6/8 -12/8   3/8  10/8      3/8  -6/8  10/8 -12/8
/// ```
///
/// and the second half is the first one backwards, negated in odd rows. The result is rounded to the
/// nearest integer. With samples of up to 255 in magnitude, 16 bits are enough in both directions.
#[inline(always)]
fn forward_8(s: &[Lanes; 8]) -> [Lanes; 8] {
    let sum = |k: usize| -> Lanes { std::array::from_fn(|i| s[k][i] + s[7 - k][i]) };
    let difference = |k: usize| -> Lanes { std::array::from_fn(|i| s[k][i] - s[7 - k][i]) };

    let (a, b, c, d) = (sum(0), sum(1), sum(2), sum(3));
    let outer: Lanes = std::array::from_fn(|i| a[i] + d[i]);
    let inner: Lanes = std::array::from_fn(|i| b[i] + c[i]);
    let outer_rest: Lanes = std::array::from_fn(|i| a[i] - d[i]);
    let inner_rest: Lanes = std::array::from_fn(|i| b[i] - c[i]);

    // Eighths would not fit 16 bits, so the lowest three bits are multiplied on their own.
    let differences = [difference(0), difference(1), difference(2), difference(3)];
    let high = differences.map(|lanes| lanes.map(|value| value >> 3));
    let low = differences.map(|lanes| lanes.map(|value| value & 7));
    let odd = |eighths: [i16; 4]| -> Lanes {
        std::array::from_fn(|i| {
            let times =
                |part: &[Lanes; 4]| -> i16 { (0..4).map(|k| part[k][i] * eighths[k]).sum() };
            times(&high) + ((times(&low) + 4) >> 3)
        })
    };
    [
        std::array::from_fn(|i| outer[i] + inner[i]),
        odd([12, 10, 6, 3]),
        std::array::from_fn(|i| outer_rest[i] + ((inner_rest[i] + 1) >> 1)),
        odd([10, -3, -12, -6]),
        std::array::from_fn(|i| outer[i] - inner[i]),
        odd([6, -12, 3, 10]),
        std::array::from_fn(|i| ((outer_rest[i] + 1) >> 1) - inner_rest[i]),
        odd([3, -6, 10, -12]),
    ]
}

#[inline(always)]
fn transposed(s: &[Lanes; 8]) -> [Lanes; 8] {
    let mut out = [[0; 8]; 8];
    for (y, row) in s.iter().enumerate() {
        for (x, &value) in row.iter().enumerate() {
            out[x][y] = value;
        }
    }
    out
}

/// Transforms an 8x8 block.
pub(super) fn forward_8x8(block: &mut [i16; 64]) {
    let mut rows = [[0; 8]; 8];
    for (row, from) in rows.iter_mut().zip(block.as_chunks::<8>().0) {
        row.copy_from_slice(from);
    }
    let done = transposed(&forward_8(&transposed(&forward_8(&rows))));
    for (row, to) in done.iter().zip(block.as_chunks_mut::<8>().0) {
        to.copy_from_slice(row);
    }
}

/// The 8x8 coefficient that a decoder makes of a level times `Factors::down`.
#[inline(always)]
pub(super) fn scaled_8x8(product: i32) -> i32 {
    (product + 2) >> 2
}

/// Quantises to raster order. True if any level is left. `round` is in 1/64.
#[inline]
pub(super) fn quantise<const N: usize>(
    coefficients: &[i16; N],
    factors: &Factors<N>,
    round: i32,
    levels: &mut [i16; N],
) -> bool {
    let round = round << (SHIFT - 6);
    let mut any = 0;
    for ((level, &value), up) in levels.iter_mut().zip(coefficients).zip(&factors.up) {
        let magnitude = (i32::from(value).abs() * up + round) >> SHIFT;
        *level = if value < 0 { -magnitude } else { magnitude } as i16;
        any |= magnitude;
    }
    any != 0
}

/// The transform of the sixteen DC coefficients of an Intra_16x16 macroblock. Done twice it gives
/// them back 16 times as large.
pub(super) fn hadamard_4x4(block: &[i32; 16]) -> [i32; 16] {
    #[inline(always)]
    fn turn([a, b, c, d]: [i32; 4]) -> [i32; 4] {
        let (p, q, r, s) = (a + b, a - b, c + d, c - d);
        [p + r, p - r, q - s, q + s]
    }
    let mut half = [0; 16];
    for i in 0..4 {
        let row = turn([
            block[4 * i],
            block[4 * i + 1],
            block[4 * i + 2],
            block[4 * i + 3],
        ]);
        half[4 * i..4 * i + 4].copy_from_slice(&row);
    }
    let mut out = [0; 16];
    for i in 0..4 {
        let column = turn([half[i], half[4 + i], half[8 + i], half[12 + i]]);
        for (n, value) in column.into_iter().enumerate() {
            out[4 * n + i] = value;
        }
    }
    out
}

/// The same for the four of a chroma plane.
pub(super) fn hadamard_2x2([a, b, c, d]: [i32; 4]) -> [i32; 4] {
    [a + b + c + d, a - b + c - d, a + b - c - d, a - b - c + d]
}

/// Quantises a DC coefficient that went through a Hadamard transform, which made it `2^finer` times
/// as large as the others: 2 for luma, 1 for chroma.
#[inline]
pub(super) fn quantise_dc(value: i32, finer: u32, quantiser: &Quantiser, round: i32) -> i16 {
    let up = i64::from(quantiser.small.up[0]);
    let round = i64::from(round) << (SHIFT + finer - 6);
    let magnitude = ((i64::from(value.abs()) * up + round) >> (SHIFT + finer)) as i32;
    (if value < 0 { -magnitude } else { magnitude }) as i16
}

/// Half the sum of the magnitudes that a Hadamard transform of each 4x4 block of the difference
/// gives, for a block of `W` (4, 8 or 16) columns. `predicted` has rows of 16 samples. Once the sum
/// is above `limit` it may be given up and be anything above.
#[inline]
pub(super) fn satd_rows<const W: usize>(
    source: &[u8],
    stride: usize,
    predicted: &[u8],
    height: usize,
    limit: u32,
) -> u32 {
    let mut sum = 0;
    for y in (0..height).step_by(4) {
        // One array of differences per column of the blocks: four rows of up to four blocks.
        let mut d = [[0i16; 16]; 4];
        for row in 0..4 {
            let a = &source[(y + row) * stride..][..W];
            let b = &predicted[(y + row) * 16..][..W];
            for x in 0..W {
                d[x % 4][row * 4 + x / 4] = i16::from(a[x]) - i16::from(b[x]);
            }
        }
        let turned = turn_4(&d);
        // Now across the rows, which are four apart.
        let mut e = [[0i16; 16]; 4];
        for (column, lanes) in turned.iter().enumerate() {
            for row in 0..4 {
                for block in 0..4 {
                    e[row][column * 4 + block] = lanes[row * 4 + block];
                }
            }
        }
        for lanes in turn_4(&e) {
            sum += lanes
                .iter()
                .map(|v| u32::from(v.unsigned_abs()))
                .sum::<u32>();
        }
        if sum / 2 > limit {
            break;
        }
    }
    sum / 2
}

/// One direction of a 4x4 Hadamard transform, for 16 rows or columns side by side.
#[inline(always)]
fn turn_4([a, b, c, d]: &[[i16; 16]; 4]) -> [[i16; 16]; 4] {
    #[inline(always)]
    fn each(f: impl Fn(usize) -> i16) -> [i16; 16] {
        std::array::from_fn(f)
    }
    let (p, q) = (each(|i| a[i] + b[i]), each(|i| a[i] - b[i]));
    let (r, s) = (each(|i| c[i] + d[i]), each(|i| c[i] - d[i]));
    [
        each(|i| p[i] + r[i]),
        each(|i| p[i] - r[i]),
        each(|i| q[i] - s[i]),
        each(|i| q[i] + s[i]),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::h264::decode::tables::inverse_dct_8x8;

    /// Numbers that look random but are always the same.
    fn noise(seed: u32) -> impl FnMut() -> i16 {
        let mut state = seed;
        move || {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (state >> 16) as i16 % 256
        }
    }

    #[test]
    fn fine_levels_give_the_residual_back() {
        for seed in 0..50 {
            let mut next = noise(seed);
            let quantiser = Quantiser::new(0);
            let source: [i16; 16] = std::array::from_fn(|_| next());
            let (mut block, mut levels) = (source, [0; 16]);
            forward_4x4(&mut block);
            quantise(&block, &quantiser.small, 32, &mut levels);
            let mut back = std::array::from_fn(|i| i32::from(levels[i]) * quantiser.small.down[i]);
            inverse_4x4(&mut back);
            for (a, b) in back.iter().zip(source) {
                assert!((a - i32::from(b)).abs() <= 1, "{back:?} {source:?}");
            }

            let source: [i16; 64] = std::array::from_fn(|_| next());
            let (mut block, mut levels) = (source, [0; 64]);
            forward_8x8(&mut block);
            quantise(&block, &quantiser.large, 32, &mut levels);
            let mut back =
                std::array::from_fn(|i| scaled_8x8(i32::from(levels[i]) * quantiser.large.down[i]));
            inverse_dct_8x8(&mut back);
            for (a, b) in back.iter().zip(source) {
                assert!((a - i32::from(b)).abs() <= 1, "{back:?} {source:?}");
            }
        }
    }

    /// The matrix of `forward_8` is the one that the inverse amounts to, and its rows have the
    /// lengths that `Quantiser` counts on.
    #[test]
    fn the_forward_transform_is_the_inverse_one_turned_round() {
        let mut matrix = [[0; 8]; 8];
        for (k, row) in matrix.iter_mut().enumerate() {
            // Coefficients large enough that no fraction is dropped but those of 1/64.
            let mut block = [0; 64];
            block[8 * k] = 64 * 64;
            inverse_dct_8x8(&mut block);
            *row = std::array::from_fn(|n| block[8 * n]);
            let length: i32 = row.iter().map(|v| v * v).sum();
            assert_eq!(length as u64 * 32, LENGTH_8[k] * 64 * 64);
        }
        let mut next = noise(1);
        for _ in 0..100 {
            let samples: [Lanes; 8] = std::array::from_fn(|_| std::array::from_fn(|_| next()));
            for (row, coefficients) in matrix.iter().zip(forward_8(&samples)) {
                for (i, got) in coefficients.into_iter().enumerate() {
                    let exact: i32 = (0..8).map(|n| row[n] * i32::from(samples[n][i])).sum();
                    assert_eq!(i32::from(got), (exact + 32) >> 6);
                }
            }
        }
        // The largest residuals there are, with the signs of each basis vector.
        for (a, b) in (0..8).flat_map(|a| (0..8).map(move |b| (a, b))) {
            let mut block: [i16; 64] = std::array::from_fn(|i| {
                let sign = (matrix[a][i / 8] < 0) ^ (matrix[b][i % 8] < 0);
                if sign {
                    -255
                } else {
                    255
                }
            });
            forward_8x8(&mut block);
            assert!(block[8 * a + b] > 8000);
        }
    }

    #[test]
    fn six_more_double_the_step() {
        let (fine, coarse) = (Quantiser::new(20), Quantiser::new(26));
        for i in 0..16 {
            assert_eq!(2 * fine.small.down[i], coarse.small.down[i]);
        }
        for i in 0..64 {
            assert_eq!(2 * fine.large.down[i], coarse.large.down[i]);
        }
    }
}
