//! Intra prediction (8.3). Modes are numbered as in the standard.

/// What a macroblock or block is predicted from: the samples above it (and above and to the right,
/// for 4x4 and 8x8 blocks), to its left, and at the corner between.
pub(super) struct Edges<const N: usize, const ABOVE: usize> {
    pub(super) above: Option<[u8; ABOVE]>,
    pub(super) left: Option<[u8; N]>,
    pub(super) corner: Option<u8>,
}

/// Modes of 4x4 and 8x8 blocks.
pub(super) const VERTICAL: u8 = 0;
pub(super) const HORIZONTAL: u8 = 1;
pub(super) const DC: u8 = 2;
const DOWN_LEFT: u8 = 3;
const VERTICAL_LEFT: u8 = 7;
const HORIZONTAL_UP: u8 = 8;

/// The samples around a block in one row, from the lowest on the left over the corner to the last
/// one above on the right, and what prediction makes of neighbouring ones.
pub(super) struct Around<const N: usize> {
    samples: [u8; 25],
    /// The mean of each sample and the next one.
    pairs: [u8; 25],
    /// Each sample and its neighbours, weighted 1, 2, 1.
    triples: [u8; 25],
    has_above: bool,
    has_left: bool,
    has_corner: bool,
}

fn mean(values: &[u8]) -> u32 {
    let sum: u32 = values.iter().map(|&v| u32::from(v)).sum();
    let count = values.len() as u32;
    (sum + count / 2) / count
}

fn weighted(a: u8, b: u8, c: u8) -> u8 {
    ((u32::from(a) + 2 * u32::from(b) + u32::from(c) + 2) >> 2) as u8
}

impl<const N: usize> Around<N> {
    pub(super) fn new<const ABOVE: usize>(edges: &Edges<N, ABOVE>) -> Self {
        let mut samples = [128; 25];
        if let Some(left) = &edges.left {
            for (to, from) in samples[..N].iter_mut().zip(left.iter().rev()) {
                *to = *from;
            }
        }
        if let Some(corner) = edges.corner {
            samples[N] = corner;
        }
        if let Some(above) = &edges.above {
            samples[N + 1..][..2 * N].copy_from_slice(&above[..2 * N]);
        }
        let mut around = Around {
            samples,
            pairs: [0; 25],
            triples: [0; 25],
            has_above: edges.above.is_some(),
            has_left: edges.left.is_some(),
            has_corner: edges.corner.is_some(),
        };
        around.prepare();
        around
    }

    fn prepare(&mut self) {
        for i in 0..3 * N {
            let [a, b] = [self.samples[i], self.samples[i + 1]].map(u32::from);
            self.pairs[i] = ((a + b + 1) >> 1) as u8;
        }
        for i in 1..3 * N {
            let s = &self.samples;
            self.triples[i] = weighted(s[i - 1], s[i], s[i + 1]);
        }
    }

    /// Smooths the samples, which 8x8 blocks are predicted from (8.3.2.2.1).
    pub(super) fn smooth(&mut self) {
        let s = self.samples;
        let last = 3 * N;
        let mut out = self.triples;
        // Where a neighbour is missing, the sample stands in for it.
        out[0] = weighted(s[0], s[0], s[1]);
        out[last] = weighted(s[last - 1], s[last], s[last]);
        if !self.has_corner {
            out[N - 1] = weighted(s[N - 2], s[N - 1], s[N - 1]);
            out[N + 1] = weighted(s[N + 1], s[N + 1], s[N + 2]);
        } else if !self.has_above {
            out[N] = weighted(s[N - 1], s[N], s[N]);
        } else if !self.has_left {
            out[N] = weighted(s[N], s[N], s[N + 1]);
        }
        self.samples = out;
        self.prepare();
    }

    pub(super) fn allows(&self, mode: u8) -> bool {
        match mode {
            DC => true,
            HORIZONTAL | HORIZONTAL_UP => self.has_left,
            VERTICAL | DOWN_LEFT | VERTICAL_LEFT => self.has_above,
            _ => self.has_corner && self.has_left && self.has_above,
        }
    }

    /// The prediction in rows of `N`. The mode must be one that `allows` is true for.
    #[inline(always)]
    pub(super) fn predict<const SIZE: usize>(&self, mode: u8) -> [u8; SIZE] {
        let (s, pairs, triples) = (&self.samples, &self.pairs, &self.triples);
        match mode {
            VERTICAL => fill::<N, SIZE>(|x, _| s[N + 1 + x]),
            HORIZONTAL => fill::<N, SIZE>(|_, y| s[N - 1 - y]),
            DC => {
                let (above, left) = (&s[N + 1..2 * N + 1], &s[..N]);
                let value = match (self.has_above, self.has_left) {
                    (true, true) => {
                        let sum: u32 = above.iter().chain(left).map(|&v| u32::from(v)).sum();
                        (sum + N as u32) / (2 * N as u32)
                    }
                    (true, false) => mean(above),
                    (false, true) => mean(left),
                    (false, false) => 128,
                };
                [value as u8; SIZE]
            }
            DOWN_LEFT => fill::<N, SIZE>(|x, y| {
                if x + y == 2 * N - 2 {
                    weighted(s[3 * N - 1], s[3 * N], s[3 * N])
                } else {
                    triples[N + 2 + x + y]
                }
            }),
            // Down and to the right.
            4 => fill::<N, SIZE>(|x, y| triples[N + x - y]),
            // Steeper than that.
            5 => fill::<N, SIZE>(|x, y| match 2 * x as i32 - y as i32 {
                -1 => triples[N],
                z if z < 0 => triples[N + 1 + 2 * x - y],
                z if z % 2 == 0 => pairs[N + x - y / 2],
                _ => triples[N + x - y / 2],
            }),
            // Flatter.
            6 => fill::<N, SIZE>(|x, y| match 2 * y as i32 - x as i32 {
                -1 => triples[N],
                z if z < 0 => triples[N - 1 + x - 2 * y],
                z if z % 2 == 0 => pairs[N - 1 + x / 2 - y],
                _ => triples[N + x / 2 - y],
            }),
            VERTICAL_LEFT => fill::<N, SIZE>(|x, y| {
                if y % 2 == 0 {
                    pairs[N + 1 + x + y / 2]
                } else {
                    triples[N + 2 + x + y / 2]
                }
            }),
            _ => fill::<N, SIZE>(|x, y| {
                let z = x + 2 * y;
                if z > 2 * N - 3 {
                    s[0]
                } else if z == 2 * N - 3 {
                    weighted(s[1], s[0], s[0])
                } else if z % 2 == 0 {
                    pairs[N - 2 - y - x / 2]
                } else {
                    triples[N - 2 - y - x / 2]
                }
            }),
        }
    }
}

#[inline(always)]
fn fill<const N: usize, const SIZE: usize>(f: impl Fn(usize, usize) -> u8) -> [u8; SIZE] {
    std::array::from_fn(|i| f(i % N, i / N))
}

/// Modes of Intra_16x16 macroblocks: vertical, horizontal, DC, plane. `None` if the samples that
/// the mode needs are not there.
pub(super) fn predict_16x16(edges: &Edges<16, 16>, mode: u8) -> Option<[u8; 256]> {
    let mut out = [0; 256];
    match mode {
        0 => {
            let above = edges.above?;
            for row in out.as_chunks_mut::<16>().0 {
                row.copy_from_slice(&above);
            }
        }
        1 => {
            let left = edges.left?;
            for (row, value) in out.as_chunks_mut::<16>().0.iter_mut().zip(left) {
                row.fill(value);
            }
        }
        2 => {
            let value = match (&edges.above, &edges.left) {
                (Some(above), Some(left)) => {
                    let sum: u32 = above.iter().chain(left).map(|&v| u32::from(v)).sum();
                    (sum + 16) >> 5
                }
                (Some(one), None) | (None, Some(one)) => mean(one),
                (None, None) => 128,
            };
            out.fill(value as u8);
        }
        _ => plane::<16>(&edges.above?, &edges.left?, edges.corner?, 5, &mut out),
    }
    Some(out)
}

/// A plane through the samples around (8.3.3.4 and 8.3.4.4). `factor` is 5 for 16 samples and 34
/// for 8.
fn plane<const N: usize>(above: &[u8; N], left: &[u8; N], corner: u8, factor: i32, out: &mut [u8]) {
    let half = N / 2;
    let slope = |samples: &[u8; N]| {
        let at = |i: usize| i32::from(samples[i]);
        let before = |i: usize| {
            if i == half {
                corner.into()
            } else {
                at(half - 1 - i)
            }
        };
        let sum: i32 = (1..=half)
            .map(|i| i as i32 * (at(half - 1 + i) - before(i)))
            .sum();
        (factor * sum + 32) >> 6
    };
    let (b, c) = (slope(above), slope(left));
    let a = 16 * (i32::from(left[N - 1]) + i32::from(above[N - 1]));
    let middle = half as i32 - 1;
    for (y, row) in out.as_chunks_mut::<N>().0.iter_mut().enumerate() {
        for (x, to) in row.iter_mut().enumerate() {
            let value = a + b * (x as i32 - middle) + c * (y as i32 - middle) + 16;
            *to = (value >> 5).clamp(0, 255) as u8;
        }
    }
}

/// Modes of a chroma plane: DC, horizontal, vertical, plane.
pub(super) fn predict_chroma(edges: &Edges<8, 8>, mode: u8) -> Option<[u8; 64]> {
    let mut out = [0; 64];
    match mode {
        0 => {
            for block in 0..4 {
                let (x, y) = (block % 2 * 4, block / 2 * 4);
                let above = edges.above.as_ref().map(|s| &s[x..x + 4]);
                let left = edges.left.as_ref().map(|s| &s[y..y + 4]);
                let value = match (above, left) {
                    // The blocks beside the diagonal prefer the edge they touch.
                    (Some(one), _) if (x, y) == (4, 0) => mean(one),
                    (_, Some(one)) if (x, y) == (0, 4) => mean(one),
                    (Some(above), Some(left)) => {
                        let sum: u32 = above.iter().chain(left).map(|&v| u32::from(v)).sum();
                        (sum + 4) >> 3
                    }
                    (Some(one), None) | (None, Some(one)) => mean(one),
                    (None, None) => 128,
                };
                for row in out[8 * y..].as_chunks_mut::<8>().0.iter_mut().take(4) {
                    row[x..x + 4].fill(value as u8);
                }
            }
        }
        1 => {
            let left = edges.left?;
            for (row, value) in out.as_chunks_mut::<8>().0.iter_mut().zip(left) {
                row.fill(value);
            }
        }
        2 => {
            let above = edges.above?;
            for row in out.as_chunks_mut::<8>().0 {
                row.copy_from_slice(&above);
            }
        }
        _ => plane::<8>(&edges.above?, &edges.left?, edges.corner?, 34, &mut out),
    }
    Some(out)
}
