//! Motion: reference frames with their samples in between, prediction from them (8.4.2.2), and the
//! search for vectors.

use super::transform::satd_rows;

/// In quarter luma samples, across and down.
pub(super) type Vector = [i16; 2];

/// How many luma samples are repeated around a reference frame. Vectors may lead out of the frame,
/// but no block reaches farther than this.
const MARGIN: usize = 32;

/// A block may stick out of the frame by this much: samples in between need some beyond it.
const REACH: i32 = MARGIN as i32 - 4;

/// How far a vector may point to the left and right, in quarter samples (A.3.1: from -2048 samples to
/// 2047.75, at every level).
const ACROSS: std::ops::RangeInclusive<i16> = -8192..=8191;

/// A plane with its border repeated around it.
pub(super) struct Padded {
    samples: Vec<u8>,
    stride: usize,
    margin: usize,
}

impl Padded {
    fn new(samples: &[u8], width: usize, margin: usize) -> Self {
        let stride = width + 2 * margin;
        let height = samples.len() / width;
        let mut out = Vec::with_capacity(stride * (height + 2 * margin));
        let row = |out: &mut Vec<u8>, y: usize| {
            let row = &samples[y * width..][..width];
            out.resize(out.len() + margin, row[0]);
            out.extend_from_slice(row);
            out.resize(out.len() + margin, row[width - 1]);
        };
        for y in 0..height + 2 * margin {
            row(&mut out, y.saturating_sub(margin).min(height - 1));
        }
        Padded {
            samples: out,
            stride,
            margin,
        }
    }

    /// The samples from (`x`, `y`) on, which may lie in the margin.
    #[inline(always)]
    fn from(&self, x: i32, y: i32) -> &[u8] {
        let margin = self.margin as i32;
        &self.samples[(y + margin) as usize * self.stride + (x + margin) as usize..]
    }
}

/// A frame that others are predicted from.
pub(super) struct Reference {
    /// Luma, and what lies half a sample to the right, below, and both.
    luma: [Padded; 4],
    chroma: [Padded; 2],
    width: i32,
    height: i32,
}

#[inline(always)]
fn six_taps(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32) -> i32 {
    a + f - 5 * (b + e) + 20 * (c + d)
}

impl Reference {
    /// From planes of whole macroblocks without padding.
    pub(super) fn new(planes: &[Vec<u8>; 3], width: usize) -> Self {
        let [y, cb, cr] = planes;
        let whole = Padded::new(y, width, MARGIN);
        let stride = whole.stride;
        let rows = whole.samples.len() / stride;
        let empty = || Padded {
            samples: whole.samples.clone(),
            stride,
            margin: MARGIN,
        };
        let (mut right, mut below, mut both) = (empty(), empty(), empty());
        // Sums of six rows, for the samples between four others.
        let mut sums = vec![0i16; stride];
        // The outermost rows and columns, which lack neighbours, are never read.
        for y in 2..rows - 3 {
            let row = |dy: usize| &whole.samples[(y + dy - 2) * stride..][..stride];
            let s: [&[u8]; 6] = std::array::from_fn(row);
            for (x, to) in sums.iter_mut().enumerate() {
                let at = |n: usize| i32::from(s[n][x]);
                *to = six_taps(at(0), at(1), at(2), at(3), at(4), at(5)) as i16;
            }
            let here = y * stride..(y + 1) * stride;
            for (to, sum) in below.samples[here.clone()].iter_mut().zip(&sums) {
                *to = ((i32::from(*sum) + 16) >> 5).clamp(0, 255) as u8;
            }
            let to = &mut right.samples[here.clone()][2..stride - 3];
            for (to, w) in to.iter_mut().zip(s[2].windows(6)) {
                let at = |n: usize| i32::from(w[n]);
                let sum = six_taps(at(0), at(1), at(2), at(3), at(4), at(5));
                *to = ((sum + 16) >> 5).clamp(0, 255) as u8;
            }
            let to = &mut both.samples[here][2..stride - 3];
            for (to, w) in to.iter_mut().zip(sums.windows(6)) {
                let at = |n: usize| i32::from(w[n]);
                let sum = six_taps(at(0), at(1), at(2), at(3), at(4), at(5));
                *to = ((sum + 512) >> 10).clamp(0, 255) as u8;
            }
        }
        Reference {
            width: width as i32,
            height: (y.len() / width) as i32,
            luma: [whole, right, below, both],
            chroma: [cb, cr].map(|p| Padded::new(p, width / 2, MARGIN / 2)),
        }
    }

    /// Whether a block of `size` at (`x`, `y`) can be predicted with `vector`.
    #[inline(always)]
    pub(super) fn covers(&self, [x, y]: [i32; 2], size: [i32; 2], vector: Vector) -> bool {
        let x = x + (i32::from(vector[0]) >> 2);
        let y = y + (i32::from(vector[1]) >> 2);
        ACROSS.contains(&vector[0])
            && x >= -REACH
            && y >= -REACH
            && x + size[0] <= self.width + REACH
            && y + size[1] <= self.height + REACH
    }

    /// The two planes (the same one twice for whole and some half samples) whose mean is the
    /// prediction, from the block's first sample on.
    #[inline(always)]
    fn sources(&self, [x, y]: [i32; 2], vector: Vector) -> [&[u8]; 2] {
        let [vx, vy] = vector.map(i32::from);
        let (x, y) = (x + (vx >> 2), y + (vy >> 2));
        // Which plane, and how many samples to the right and below.
        const WHOLE: u8 = 0;
        const RIGHT: u8 = 1;
        const BELOW: u8 = 2;
        const BOTH: u8 = 3;
        type From = (u8, i32, i32);
        #[rustfmt::skip]
        const PAIRS: [[From; 2]; 16] = [
            [(WHOLE, 0, 0), (WHOLE, 0, 0)], [(WHOLE, 0, 0), (RIGHT, 0, 0)],
            [(RIGHT, 0, 0), (RIGHT, 0, 0)], [(WHOLE, 1, 0), (RIGHT, 0, 0)],
            [(WHOLE, 0, 0), (BELOW, 0, 0)], [(RIGHT, 0, 0), (BELOW, 0, 0)],
            [(RIGHT, 0, 0), (BOTH, 0, 0)],  [(RIGHT, 0, 0), (BELOW, 1, 0)],
            [(BELOW, 0, 0), (BELOW, 0, 0)], [(BELOW, 0, 0), (BOTH, 0, 0)],
            [(BOTH, 0, 0), (BOTH, 0, 0)],   [(BOTH, 0, 0), (BELOW, 1, 0)],
            [(WHOLE, 0, 1), (BELOW, 0, 0)], [(BELOW, 0, 0), (RIGHT, 0, 1)],
            [(BOTH, 0, 0), (RIGHT, 0, 1)],  [(BELOW, 1, 0), (RIGHT, 0, 1)],
        ];
        PAIRS[((vy & 3) * 4 + (vx & 3)) as usize]
            .map(|(plane, dx, dy)| self.luma[usize::from(plane & 3)].from(x + dx, y + dy))
    }

    /// Predicts the luma of a block into `out`, whose rows are 16 samples apart.
    #[inline]
    pub(super) fn luma<const W: usize>(
        &self,
        at: [i32; 2],
        height: usize,
        vector: Vector,
        out: &mut [u8],
    ) {
        let stride = self.luma[0].stride;
        let [a, b] = self.sources(at, vector);
        let rows = a.chunks(stride).zip(b.chunks(stride));
        for (to, (a, b)) in out.chunks_mut(16).zip(rows).take(height) {
            let (to, a, b) = (&mut to[..W], &a[..W], &b[..W]);
            for ((to, &a), &b) in to.iter_mut().zip(a).zip(b) {
                *to = ((u16::from(a) + u16::from(b) + 1) >> 1) as u8;
            }
        }
    }

    /// Predicts the same block of a chroma plane into `out`, whose rows are 8 samples apart. Place
    /// and size are those of the luma block.
    pub(super) fn chroma(
        &self,
        plane: usize,
        [x, y]: [i32; 2],
        [width, height]: [usize; 2],
        vector: Vector,
        out: &mut [u8],
    ) {
        let from = &self.chroma[plane];
        let [vx, vy] = vector.map(i32::from);
        let samples = from.from(x / 2 + (vx >> 3), y / 2 + (vy >> 3));
        let (fx, fy) = ((vx & 7) as u16, (vy & 7) as u16);
        let width = width / 2;
        for (row, to) in out.chunks_mut(8).take(height / 2).enumerate() {
            let upper = &samples[row * from.stride..][..width + 1];
            let lower = &samples[(row + 1) * from.stride..][..width + 1];
            let weights = [(8 - fx) * (8 - fy), fx * (8 - fy), (8 - fx) * fy, fx * fy];
            for (x, to) in to[..width].iter_mut().enumerate() {
                let around = [upper[x], upper[x + 1], lower[x], lower[x + 1]];
                let sum: u16 = (0..4).map(|i| weights[i] * u16::from(around[i])).sum();
                *to = ((sum + 32) >> 6) as u8;
            }
        }
    }
}

/// The sum of absolute differences of blocks of `W` columns. Once it is above `limit` it may be
/// given up and be anything above.
#[inline(always)]
fn difference<const W: usize>(
    a: &[u8],
    stride_a: usize,
    b: &[u8],
    stride_b: usize,
    height: usize,
    limit: u32,
) -> u32 {
    let mut sum = 0;
    for y in 0..height {
        let a = &a[y * stride_a..][..W];
        let b = &b[y * stride_b..][..W];
        let row = a.iter().zip(b).map(|(a, b)| u32::from(a.abs_diff(*b)));
        sum += row.sum::<u32>();
        if y % 4 == 3 && sum > limit {
            break;
        }
    }
    sum
}

/// Looks for the vector that predicts a block best.
pub(super) struct Search<'a> {
    /// The frame to encode, from the block's first sample on.
    pub(super) source: &'a [u8],
    pub(super) stride: usize,
    pub(super) reference: &'a Reference,
    /// Where the block is, and its size.
    pub(super) at: [i32; 2],
    pub(super) size: [usize; 2],
    /// What the vector is sent as a difference to.
    pub(super) predictor: Vector,
    /// What a bit is worth in sums of differences, times 16.
    pub(super) lambda: u32,
    /// The longest vector up or down.
    pub(super) farthest: i32,
}

/// A vector and what it costs in sums of (transformed) differences, its bits included.
#[derive(Clone, Copy, Debug)]
pub(super) struct Found {
    pub(super) vector: Vector,
    pub(super) cost: u32,
}

impl Search<'_> {
    /// Finds the best whole-sample vector near one of `guesses`, then the best in between.
    pub(super) fn run(&self, guesses: &[Vector], wide: bool) -> Found {
        let mut best = Found {
            vector: [0; 2],
            cost: u32::MAX,
        };
        self.try_whole(&mut best, [0; 2]);
        for guess in [&[self.predictor], guesses].into_iter().flatten() {
            let whole = guess.map(|v| (v + 2) >> 2 << 2);
            if whole != best.vector {
                self.try_whole(&mut best, whole);
            }
        }
        // Some steps away, to find motion that no neighbour has, unless the prediction is good.
        let pixels = (self.size[0] * self.size[1]) as u32;
        if wide && best.cost > 2 * pixels {
            for step in [16, 8, 4] {
                self.around(&mut best, &SQUARE, 4 * step, Self::try_whole);
            }
        }
        for _ in 0..16 {
            if !self.around(&mut best, &HEXAGON, 4, Self::try_whole) {
                break;
            }
        }
        self.around(&mut best, &SQUARE, 4, Self::try_whole);
        self.refine(best.vector)
    }

    /// Finds the best vector between whole samples around `vector`, which is one of those that can
    /// be used.
    pub(super) fn refine(&self, vector: Vector) -> Found {
        let mut best = Found {
            vector,
            cost: self.transformed(vector, u32::MAX),
        };
        // To the halves, then to the quarters.
        self.closer(&mut best, 2);
        self.closer(&mut best, 1);
        best
    }

    /// Tries the vectors `step` quarter samples to each side, then the corner between the better
    /// two sides.
    fn closer(&self, best: &mut Found, step: i16) {
        let [x, y] = best.vector;
        let cost = |vector: Vector, limit: u32| match self.allows(vector) {
            true => self.transformed(vector, limit),
            false => u32::MAX,
        };
        let better = |one: Vector, other: Vector| {
            let one = (cost(one, u32::MAX), one);
            one.min((cost(other, one.0), other))
        };
        let across = better([x - step, y], [x + step, y]);
        let along = better([x, y - step], [x, y + step]);
        let corner = [across.1[0], along.1[1]];
        let lowest = best.cost.min(across.0).min(along.0);
        for (cost, vector) in [across, along, (cost(corner, lowest), corner)] {
            if cost < best.cost {
                *best = Found { vector, cost };
            }
        }
    }

    /// Tries the vectors at `step` quarter samples times `pattern` around the best one so far.
    #[inline(always)]
    fn around(
        &self,
        best: &mut Found,
        pattern: &[[i16; 2]],
        step: i16,
        test: impl Fn(&Self, &mut Found, Vector) -> bool,
    ) -> bool {
        let [x, y] = best.vector;
        let mut better = false;
        for [dx, dy] in pattern {
            better |= test(self, best, [x + dx * step, y + dy * step]);
        }
        better
    }

    fn allows(&self, vector: Vector) -> bool {
        i32::from(vector[1]).abs() <= self.farthest
            && self
                .reference
                .covers(self.at, self.size.map(|s| s as i32), vector)
    }

    #[inline(always)]
    fn rate(&self, vector: Vector) -> u32 {
        let bits = |t: usize| {
            let difference = (i32::from(vector[t]) - i32::from(self.predictor[t])).unsigned_abs();
            2 * (32 - difference.leading_zeros()) + 1
        };
        (self.lambda * (bits(0) + bits(1))) >> 4
    }

    #[inline]
    fn try_whole(&self, best: &mut Found, vector: Vector) -> bool {
        if !self.allows(vector) {
            return false;
        }
        let rate = self.rate(vector);
        if rate >= best.cost {
            return false;
        }
        let plane = &self.reference.luma[0];
        let x = self.at[0] + i32::from(vector[0] >> 2);
        let y = self.at[1] + i32::from(vector[1] >> 2);
        let from = plane.from(x, y);
        let difference = match self.size[0] {
            16 => difference::<16>,
            _ => difference::<8>,
        };
        let limit = best.cost - rate;
        let cost = rate
            + difference(
                self.source,
                self.stride,
                from,
                plane.stride,
                self.size[1],
                limit,
            );
        if cost < best.cost {
            *best = Found { vector, cost };
            return true;
        }
        false
    }

    /// The cost by the differences after a transform, which is nearer to what they cost to send.
    /// Anything above `limit` if it is above that.
    fn transformed(&self, vector: Vector, limit: u32) -> u32 {
        let rate = self.rate(vector);
        let limit = limit.saturating_sub(rate);
        let mut predicted = [0; 256];
        let [width, height] = self.size;
        let distance = if width == 16 {
            self.reference
                .luma::<16>(self.at, height, vector, &mut predicted);
            satd_rows::<16>(self.source, self.stride, &predicted, height, limit)
        } else {
            self.reference
                .luma::<8>(self.at, height, vector, &mut predicted);
            satd_rows::<8>(self.source, self.stride, &predicted, height, limit)
        };
        distance.saturating_add(rate)
    }
}

const SQUARE: [[i16; 2]; 8] = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
];

const HEXAGON: [[i16; 2]; 6] = [[-2, 0], [-1, -2], [1, -2], [2, 0], [1, 2], [-1, 2]];

#[cfg(test)]
mod tests {
    use super::*;

    /// Only in a wide frame can a vector be too long without leading out of it.
    #[test]
    fn vectors_are_at_most_2048_samples_wide() {
        let (width, height) = (8192, 16);
        // Each block of columns has a pattern of its own, and the block at 4096 looks like that at
        // 1024 and, less so, like that at 2400.
        let pattern = |x: usize, y: usize| ((x * 31 + y * 17) ^ (x * y)) as u8;
        let mut luma = vec![0; width * height];
        for y in 0..height {
            for x in 0..width {
                luma[y * width + x] = match x {
                    1024..1040 => pattern(x - 1024, y),
                    2400..2416 => pattern(x - 2400, y) / 2,
                    _ => 255,
                };
            }
        }
        let grey = vec![128; width * height / 4];
        let reference = Reference::new(&[luma, grey.clone(), grey], width);
        let covers = |x, across| reference.covers([x, 0], [16, 16], [across, 0]);
        assert!(covers(4096, -8192) && covers(4096, 8191));
        assert!(!covers(4096, -8193) && !covers(4096, 8192));

        let source: Vec<u8> = (0..256).map(|n| pattern(n % 16, n / 16)).collect();
        let search = Search {
            source: &source,
            stride: 16,
            reference: &reference,
            at: [4096, 0],
            size: [16, 16],
            predictor: [0, 0],
            lambda: 16,
            farthest: 255,
        };
        let guess = |x: i16| [4 * (x - 4096), 0];
        let found = search.run(&[guess(1024), guess(2400)], true);
        assert_eq!(found.vector, guess(2400));
    }
}
