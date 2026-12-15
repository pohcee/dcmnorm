//! The 8x8 inverse DCT in integers: the same result on every target, within the error bounds of
//! IEEE 1180 that ISO/IEC 13818-2 Annex A asks for.

/// Fraction bits of the constants below.
const CONST_BITS: u32 = 24;
/// Fraction bits kept between the two passes. IEEE 1180 is content with 3, but then rounding errors
/// add up over hundreds of P pictures. One pass grows a value at most 2.65 times, so -2048 gives at
/// most 2048 * 2.65 * 2^16 < 2^29 in between and 2048 * 2.65 * 2.65 * 2^(24 + 16) < 2^54 in the end.
const PASS_BITS: u32 = 16;

// cos(k * pi / 16) / 2, in CONST_BITS fraction bits.
const C1: i64 = 8_227_423;
const C2: i64 = 7_750_063;
const C3: i64 = 6_974_873;
const C4: i64 = 5_931_642;
const C5: i64 = 4_660_461;
const C6: i64 = 3_210_181;
const C7: i64 = 1_636_536;

/// One 8-point transform, split into its even and odd coefficients. The result has CONST_BITS more
/// fraction bits than the input.
#[inline(always)]
fn transform(x: [i32; 8]) -> [i64; 8] {
    let x = x.map(i64::from);
    let sum = C4 * (x[0] + x[4]);
    let diff = C4 * (x[0] - x[4]);
    let outer = C2 * x[2] + C6 * x[6];
    let inner = C6 * x[2] - C2 * x[6];
    let even = [sum + outer, diff + inner, diff - inner, sum - outer];
    let odd = [
        C1 * x[1] + C3 * x[3] + C5 * x[5] + C7 * x[7],
        C3 * x[1] - C7 * x[3] - C1 * x[5] - C5 * x[7],
        C5 * x[1] - C1 * x[3] + C7 * x[5] + C3 * x[7],
        C7 * x[1] - C5 * x[3] + C3 * x[5] - C1 * x[7],
    ];
    [
        even[0] + odd[0],
        even[1] + odd[1],
        even[2] + odd[2],
        even[3] + odd[3],
        even[3] - odd[3],
        even[2] - odd[2],
        even[1] - odd[1],
        even[0] - odd[0],
    ]
}

/// Turns coefficients (each -2048 to 2047, row by row) into samples from -256 to 255.
pub(crate) fn idct(block: &mut [i32; 64]) {
    const ROW_SHIFT: u32 = CONST_BITS - PASS_BITS;
    const COLUMN_SHIFT: u32 = CONST_BITS + PASS_BITS;
    for r in 0..8 {
        let row = transform(std::array::from_fn(|c| block[r * 8 + c]));
        for (c, v) in row.into_iter().enumerate() {
            block[r * 8 + c] = ((v + (1 << (ROW_SHIFT - 1))) >> ROW_SHIFT) as i32;
        }
    }
    for c in 0..8 {
        let column = transform(std::array::from_fn(|r| block[r * 8 + c]));
        for (r, v) in column.into_iter().enumerate() {
            let sample = (v + (1 << (COLUMN_SHIFT - 1))) >> COLUMN_SHIFT;
            block[r * 8 + c] = sample.clamp(-256, 255) as i32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The standard's pseudo-random generator: uniform integers in `-low..=high`.
    struct Random(i32);

    impl Random {
        fn next(&mut self, low: i32, high: i32) -> i32 {
            self.0 = self.0.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let x = f64::from(self.0 & 0x7FFF_FFFE) / f64::from(0x7FFF_FFFF);
            (x * f64::from(low + high + 1)) as i32 - low
        }
    }

    /// `basis[u][x]` of the 8-point transform.
    fn basis() -> [[f64; 8]; 8] {
        let mut t = [[0.0; 8]; 8];
        for (u, row) in t.iter_mut().enumerate() {
            let scale = if u == 0 { 0.125f64.sqrt() } else { 0.5 };
            for (x, v) in row.iter_mut().enumerate() {
                let angle = (2 * x + 1) as f64 * u as f64 * std::f64::consts::PI / 16.0;
                *v = scale * angle.cos();
            }
        }
        t
    }

    /// The exact 2-D transform, rounded; `forward` gives coefficients, otherwise samples.
    fn exact(input: &[i32; 64], forward: bool, range: (f64, f64)) -> [i32; 64] {
        let t = basis();
        let weight = |i: usize, o: usize| if forward { t[o][i] } else { t[i][o] };
        let mut rows = [0.0; 64];
        for r in 0..8 {
            for o in 0..8 {
                rows[r * 8 + o] = (0..8)
                    .map(|i| weight(i, o) * f64::from(input[r * 8 + i]))
                    .sum();
            }
        }
        std::array::from_fn(|n| {
            let (o, c) = (n / 8, n % 8);
            let v: f64 = (0..8).map(|i| weight(i, o) * rows[i * 8 + c]).sum();
            (v + 0.5).floor().clamp(range.0, range.1) as i32
        })
    }

    #[test]
    fn meets_ieee_1180() {
        for (low, high) in [(256, 255), (5, 5), (300, 300)] {
            for sign in [1, -1] {
                let name = format!("range -{low}..={high}, sign {sign}");
                let mut random = Random(1);
                let (mut sum, mut squares) = ([0i64; 64], [0i64; 64]);
                for _ in 0..10_000 {
                    let samples = std::array::from_fn(|_| sign * random.next(low, high));
                    let coefs = exact(&samples, true, (-2048.0, 2047.0));
                    let reference = exact(&coefs, false, (-256.0, 255.0));
                    let mut out = coefs;
                    idct(&mut out);
                    for i in 0..64 {
                        let e = i64::from(out[i] - reference[i]);
                        assert!(e.abs() <= 1, "{name}: peak error {e}");
                        sum[i] += e;
                        squares[i] += e * e;
                    }
                }
                let mean = |v: i64| v as f64 / 10_000.0;
                for i in 0..64 {
                    assert!(mean(squares[i]) <= 0.06, "{name}: mse at {i}");
                    assert!(mean(sum[i]).abs() <= 0.015, "{name}: mean error at {i}");
                }
                let overall = |v: &[i64; 64]| mean(v.iter().sum()) / 64.0;
                // The standard allows 0.02 and 0.0015, but that adds up over hundreds of P pictures.
                assert!(overall(&squares) <= 2e-5, "{name}: {}", overall(&squares));
                assert!(overall(&sum).abs() <= 2e-5, "{name}: {}", overall(&sum));
            }
        }
        let mut zero = [0; 64];
        idct(&mut zero);
        assert_eq!(zero, [0; 64]);
    }

    #[test]
    fn extreme_input_does_not_overflow() {
        // Every sign pattern that maximises one output of the first pass, at full scale.
        let t = basis();
        for x in 0..8 {
            for y in 0..8 {
                for flip in [1.0, -1.0] {
                    let mut block: [i32; 64] = std::array::from_fn(|n| {
                        let s = t[n / 8][y] * t[n % 8][x] * flip;
                        if s < 0.0 {
                            -2048
                        } else {
                            2047
                        }
                    });
                    let reference = exact(&block, false, (-256.0, 255.0));
                    idct(&mut block);
                    assert_eq!(block, reference);
                }
            }
        }
    }
}
