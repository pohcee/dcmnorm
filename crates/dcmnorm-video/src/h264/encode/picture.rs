//! Encodes one frame: decides how each macroblock is sent, and rebuilds it as a decoder does.

use super::cabac::Bins;
use super::cabac::{initial_states, write_levels, Coder, Cost, CHROMA_AC, LUMA_4X4, LUMA_8X8};
use super::deblock;
use super::intra::{predict_16x16, predict_chroma, Around, Edges};
use super::macroblock::{
    write_pcm_type, Kind, Levels, Macroblock, MbInfo, Neighbours, Shape, ORDER,
};
use super::motion::{Found, Reference, Search, Vector};
use super::transform::{
    forward_4x4, forward_8x8, hadamard_2x2, hadamard_4x4, inverse_4x4, quantise, quantise_dc,
    satd_rows, scaled_8x8, Quantiser, ROUND_INTER, ROUND_INTRA, SCAN_4X4, SCAN_8X8,
};
use crate::h264::decode::tables::{inverse_dct_8x8, QPC_TABLE};

/// What a bit is worth by quantiser, times 16: in sums of differences, and in squared ones.
#[rustfmt::skip]
const LAMBDA: [u32; 52] = [
    4, 4, 5, 5, 6, 7, 7, 8, 9, 10, 12, 13,
    15, 17, 19, 21, 23, 26, 30, 33, 37, 42, 47, 53,
    59, 66, 74, 83, 94, 105, 118, 132, 149, 167, 187, 210,
    236, 265, 297, 334, 375, 421, 472, 530, 595, 668, 749, 841,
    944, 1060, 1189, 1335,
];
#[rustfmt::skip]
const LAMBDA_SQUARED: [u32; 52] = [
    1, 1, 1, 2, 2, 3, 3, 4, 5, 7, 9, 11,
    14, 17, 22, 27, 34, 43, 54, 69, 86, 109, 137, 173,
    218, 274, 345, 435, 548, 691, 870, 1097, 1382, 1741, 2193, 2763,
    3482, 4387, 5527, 6963, 8773, 11053, 13926, 17546, 22107, 27853, 35092, 44214,
    55706, 70185, 88427, 111411,
];

/// The most bits of a macroblock (A.3.1). Its 384 samples as they are take 3072.
const LARGEST: i64 = 3200;

/// Y, Cb and Cr in whole macroblocks.
pub(super) type Planes = [Vec<u8>; 3];

/// The samples of a macroblock: luma in rows of 16, Cb and Cr in rows of 8.
#[derive(Clone)]
struct Samples {
    luma: [u8; 256],
    chroma: [[u8; 64]; 2],
}

/// What is the same for all macroblocks of a frame.
pub(super) struct Setting<'a> {
    pub(super) source: &'a Planes,
    /// `None` for a keyframe.
    pub(super) reference: Option<&'a Reference>,
    /// The macroblocks of the frame before, whose vectors are guesses for those of this one.
    pub(super) before: &'a [MbInfo],
    pub(super) mb_width: usize,
    pub(super) mb_height: usize,
    pub(super) qp: i32,
}

/// An encoded frame.
pub(super) struct Done {
    /// The slice header and what follows it.
    pub(super) slice: Vec<u8>,
    /// As a decoder rebuilds it.
    pub(super) rebuilt: Planes,
    pub(super) infos: Vec<MbInfo>,
}

/// One way to send a macroblock.
#[derive(Clone)]
struct Candidate {
    macroblock: Macroblock,
    rebuilt: Samples,
    /// Squared differences from the source.
    distortion: u32,
}

/// The chroma of a macroblock, transformed.
struct Chroma {
    dc: [[i16; 4]; 2],
    ac: [[[i16; 16]; 4]; 2],
    dc_coded: [bool; 2],
    coded: [u8; 2],
    rebuilt: [[u8; 64]; 2],
    distortion: u32,
}

impl Chroma {
    fn pattern(&self) -> u8 {
        if self.coded != [0; 2] {
            2
        } else {
            u8::from(self.dc_coded != [false; 2])
        }
    }
}

fn squared(a: &[u8], b: &[u8]) -> u32 {
    let pairs = a.iter().zip(b);
    pairs
        .map(|(&a, &b)| {
            let difference = i32::from(a) - i32::from(b);
            (difference * difference) as u32
        })
        .sum()
}

/// Encodes a frame. `header` is the slice header.
pub(super) fn encode(setting: &Setting, header: Vec<u8>) -> Done {
    let count = setting.mb_width * setting.mb_height;
    let qp = setting.qp;
    let mut encoder = Encoder {
        setting,
        luma: Quantiser::new(qp),
        chroma: Quantiser::new(QPC_TABLE[qp as usize]),
        coder: Coder::new(initial_states(qp, setting.reference.is_none()), header),
        rebuilt: std::array::from_fn(|plane| vec![0; count * if plane == 0 { 256 } else { 64 }]),
        infos: Vec::with_capacity(count),
    };
    for n in 0..count {
        encoder.macroblock(n, n + 1 == count);
    }
    let mut rebuilt = encoder.rebuilt;
    deblock::filter(&mut rebuilt, &encoder.infos, setting.mb_width);
    Done {
        slice: encoder.coder.finish().1,
        rebuilt,
        infos: encoder.infos,
    }
}

struct Encoder<'a> {
    setting: &'a Setting<'a>,
    luma: Quantiser,
    chroma: Quantiser,
    coder: Coder,
    /// Before deblocking, which needs the whole picture.
    rebuilt: Planes,
    infos: Vec<MbInfo>,
}

/// The macroblock in work.
struct Work<'a> {
    column: usize,
    row: usize,
    around: Neighbours<'a>,
    source: Samples,
}

/// How rebuilt samples come together around and in a macroblock: rows of 32, of which the first one
/// is above it. The macroblock starts at (1, 1).
struct Canvas([u8; 32 * 17]);

impl Canvas {
    fn around<const N: usize, const ABOVE: usize>(
        &self,
        work: &Work,
        [x, y]: [usize; 2],
    ) -> Around<N> {
        let at = 32 * (1 + y) + 1 + x;
        let has_left = x > 0 || work.around.left.is_some();
        let has_above = y > 0 || work.around.above.is_some();
        let has_corner = match (x, y) {
            (0, 0) => work.around.above_left.is_some(),
            (0, _) => has_left,
            (_, 0) => has_above,
            _ => true,
        };
        // Which blocks to the right are there depends on the order they are sent in.
        let right = x + N;
        let has_right = if y == 0 {
            if right < 16 {
                has_above
            } else {
                work.around.above_right.is_some()
            }
        } else {
            let order = |x: usize, y: usize| (x & 4) / 4 + (y & 4) / 2 + (x & 8) / 2 + (y & 8);
            right < 16 && order(right, y - N) < order(x, y)
        };
        Around::new::<ABOVE>(&Edges {
            above: has_above.then(|| {
                std::array::from_fn(|i| {
                    let i = if has_right { i } else { i.min(N - 1) };
                    self.0[at - 32 + i]
                })
            }),
            left: has_left.then(|| std::array::from_fn(|i| self.0[at + 32 * i - 1])),
            corner: has_corner.then(|| self.0[at - 33]),
        })
    }

    fn put<const N: usize>(&mut self, [x, y]: [usize; 2], block: &[u8]) {
        for (row, from) in block.as_chunks::<N>().0.iter().enumerate() {
            self.0[32 * (1 + y + row) + 1 + x..][..N].copy_from_slice(from);
        }
    }

    fn luma(&self) -> [u8; 256] {
        std::array::from_fn(|i| self.0[32 * (1 + i / 16) + 1 + i % 16])
    }
}

impl Encoder<'_> {
    /// Encodes macroblock `n`.
    fn macroblock(&mut self, n: usize, last: bool) {
        let width = self.setting.mb_width;
        let (column, row) = (n % width, n / width);
        let (has_left, has_above) = (column > 0, row > 0);
        let infos = &self.infos;
        let work = Work {
            column,
            row,
            around: Neighbours {
                left: has_left.then(|| &infos[n - 1]),
                above: has_above.then(|| &infos[n - width]),
                above_left: (has_left && has_above).then(|| &infos[n - width - 1]),
                above_right: (has_above && column + 1 < width).then(|| &infos[n - width + 1]),
            },
            source: self.source(column, row),
        };
        let predicted = self.setting.reference.is_some();
        let best = match self.setting.reference {
            Some(reference) => self.choose_predicted(&work, reference),
            None => self.choose_intra(&work, u64::MAX).0,
        };

        let mut coder = self.coder.clone();
        let Candidate {
            mut macroblock,
            mut rebuilt,
            ..
        } = best;
        macroblock.write(&mut coder, &work.around, predicted);
        if coder.len() - self.coder.len() > LARGEST {
            // Sent as it is.
            coder = self.coder.clone();
            write_pcm_type(&mut coder, &work.around, predicted);
            let (states, mut bytes) = coder.finish();
            rebuilt = work.source.clone();
            bytes.extend(rebuilt.luma);
            bytes.extend(rebuilt.chroma.as_flattened());
            coder = Coder::new(states, bytes);
            macroblock.info = MbInfo {
                coded: u16::MAX,
                chroma_coded: [15; 2],
                dc_coded: [true; 3],
                luma_pattern: 15,
                chroma_pattern: 2,
                // It counts as quantised without loss.
                ..MbInfo::new(Kind::Pcm, 0)
            };
        }
        coder.terminate(last);
        self.coder = coder;
        self.infos.push(macroblock.info);
        self.store(column, row, &rebuilt);
    }

    fn source(&self, column: usize, row: usize) -> Samples {
        let width = self.setting.mb_width;
        let planes = self.setting.source;
        let block = |plane: usize, size: usize, to: &mut [u8]| {
            let stride = width * size;
            let from = &planes[plane][row * size * stride + column * size..];
            for (to, from) in to.chunks_exact_mut(size).zip(from.chunks(stride)) {
                to.copy_from_slice(&from[..size]);
            }
        };
        let mut samples = Samples {
            luma: [0; 256],
            chroma: [[0; 64]; 2],
        };
        block(0, 16, &mut samples.luma);
        for (plane, to) in samples.chroma.iter_mut().enumerate() {
            block(1 + plane, 8, to);
        }
        samples
    }

    fn store(&mut self, column: usize, row: usize, samples: &Samples) {
        let [cb, cr] = &samples.chroma;
        let blocks: [(&[u8], usize); 3] = [(&samples.luma, 16), (cb, 8), (cr, 8)];
        for (plane, (from, size)) in self.rebuilt.iter_mut().zip(blocks) {
            let stride = self.setting.mb_width * size;
            let to = &mut plane[row * size * stride + column * size..];
            for (to, from) in to.chunks_mut(stride).zip(from.chunks_exact(size)) {
                to[..size].copy_from_slice(from);
            }
        }
    }

    /// The samples around a macroblock of a plane, for its prediction as a whole.
    fn edges<const N: usize>(&self, work: &Work, plane: usize) -> Edges<N, N> {
        let stride = self.setting.mb_width * N;
        let at = work.row * N * stride + work.column * N;
        let samples = &self.rebuilt[plane];
        let (left, above) = (work.around.left.is_some(), work.around.above.is_some());
        Edges {
            above: above.then(|| std::array::from_fn(|i| samples[at - stride + i])),
            left: left.then(|| std::array::from_fn(|i| samples[at + i * stride - 1])),
            corner: (left && above).then(|| samples[at - stride - 1]),
        }
    }

    /// What a candidate costs: its squared differences and its bits. It also completes it.
    fn price(&self, work: &Work, candidate: &mut Candidate) -> u64 {
        candidate.macroblock.complete(&work.around);
        let mut cost = Cost {
            states: self.coder.states,
            bits: 0,
        };
        let predicted = self.setting.reference.is_some();
        candidate
            .macroblock
            .write(&mut cost, &work.around, predicted);
        self.price_of(candidate.distortion, cost.bits)
    }

    /// `bits` is in 1/256.
    fn price_of(&self, distortion: u32, bits: u32) -> u64 {
        let lambda = LAMBDA_SQUARED[self.setting.qp as usize];
        (u64::from(distortion) << 12) + u64::from(bits) * u64::from(lambda)
    }

    /// Whether the levels of a block, coded as `category` with the present probabilities, are worth
    /// `worse - better` in squared differences.
    fn worth(&self, category: usize, levels: &[i16], worse: u32, better: u32) -> bool {
        if worse <= better {
            return false;
        }
        let mut cost = Cost {
            states: self.coder.states,
            bits: 0,
        };
        write_levels(&mut cost, category, levels);
        self.price_of(worse, 0) > self.price_of(better, cost.bits)
    }

    // ---- Intra ----

    /// The best way to send a macroblock without other frames, and its price. Returns early if it
    /// is clear that it will not be cheaper than `limit`.
    fn choose_intra(&self, work: &Work, limit: u64) -> (Candidate, u64) {
        let chroma = self.intra_chroma(work);
        let mut best = self.intra_16x16(work, &chroma);
        let mut lowest = self.price(work, &mut best);
        for large in [true, false] {
            // Smaller blocks seldom gain more than this.
            if lowest / 8 * 7 > limit {
                break;
            }
            let mut next = self.intra_blocks(work, &chroma, large);
            let price = self.price(work, &mut next);
            if price < lowest {
                (best, lowest) = (next, price);
            }
        }
        (best, lowest)
    }

    fn intra_chroma(&self, work: &Work) -> (u8, Chroma) {
        let edges: [Edges<8, 8>; 2] = [self.edges(work, 1), self.edges(work, 2)];
        let mut best = (u32::MAX, 0, [[0; 64]; 2]);
        for mode in 0..4 {
            let [Some(cb), Some(cr)] = [0, 1].map(|plane| predict_chroma(&edges[plane], mode))
            else {
                continue;
            };
            let predicted = [cb, cr];
            let mut cost = (LAMBDA[self.setting.qp as usize] * [1, 3, 4, 4][mode as usize]) >> 4;
            for (source, predicted) in work.source.chroma.iter().zip(&predicted) {
                // Rows of 16, as luma has.
                let mut wide = [0; 128];
                for (to, from) in wide
                    .as_chunks_mut::<16>()
                    .0
                    .iter_mut()
                    .zip(predicted.as_chunks::<8>().0)
                {
                    to[..8].copy_from_slice(from);
                }
                cost += satd_rows::<8>(source, 8, &wide, 8, u32::MAX);
            }
            if cost < best.0 {
                best = (cost, mode, predicted);
            }
        }
        (best.1, self.code_chroma(work, &best.2, ROUND_INTRA))
    }

    fn intra_candidate(&self, kind: Kind, chroma: &(u8, Chroma)) -> Candidate {
        let mut candidate = self.candidate(kind, &chroma.1);
        candidate.macroblock.info.chroma_mode = chroma.0;
        candidate
    }

    /// A candidate whose luma is still missing.
    fn candidate(&self, kind: Kind, chroma: &Chroma) -> Candidate {
        Candidate {
            macroblock: Macroblock {
                info: MbInfo {
                    chroma_pattern: chroma.pattern(),
                    chroma_coded: chroma.coded,
                    dc_coded: [false, chroma.dc_coded[0], chroma.dc_coded[1]],
                    ..MbInfo::new(kind, self.setting.qp)
                },
                levels: Levels {
                    chroma_dc: chroma.dc,
                    chroma_ac: chroma.ac,
                    ..Levels::NONE
                },
            },
            rebuilt: Samples {
                luma: [0; 256],
                chroma: chroma.rebuilt,
            },
            distortion: chroma.distortion,
        }
    }

    fn intra_16x16(&self, work: &Work, chroma: &(u8, Chroma)) -> Candidate {
        let edges: Edges<16, 16> = self.edges(work, 0);
        let mut best = (u32::MAX, 0, [0; 256]);
        for mode in 0..4 {
            let Some(predicted) = predict_16x16(&edges, mode) else {
                continue;
            };
            let cost = satd_rows::<16>(&work.source.luma, 16, &predicted, 16, u32::MAX);
            if cost < best.0 {
                best = (cost, mode, predicted);
            }
        }
        let (_, mode, predicted) = best;
        let mut candidate = self.intra_candidate(Kind::Intra16(mode), chroma);
        let Macroblock { info, levels } = &mut candidate.macroblock;

        let mut blocks = [[0; 16]; 16];
        let mut dc = [0; 16];
        for (block, [x, y]) in blocks.iter_mut().zip(ORDER) {
            *block = residual(&work.source.luma, &predicted, 16, 4 * x, 4 * y);
            forward_4x4(block);
            dc[4 * y + x] = i32::from(block[0]);
            block[0] = 0;
        }
        let dc = hadamard_4x4(&dc).map(|v| quantise_dc(v, 2, &self.luma, ROUND_INTRA));
        for (to, from) in levels.luma_dc.iter_mut().zip(SCAN_4X4) {
            *to = dc[usize::from(from)];
        }
        info.dc_coded[0] = dc != [0; 16];
        let dc = hadamard_4x4(&dc.map(i32::from));
        for (n, block) in blocks.iter().enumerate() {
            let [x, y] = ORDER[n];
            let mut quantised = [0; 16];
            if quantise(block, &self.luma.small, ROUND_INTRA, &mut quantised) {
                info.coded |= 1 << (4 * y + x);
                info.luma_pattern = 15;
                scan(&quantised, &SCAN_4X4, &mut levels.luma[16 * n..][..16]);
            }
            let mut back: [i32; 16] =
                std::array::from_fn(|i| i32::from(quantised[i]) * self.luma.small.down[i]);
            back[0] = scaled_8x8(dc[4 * y + x] * self.luma.small.down[0]);
            inverse_4x4(&mut back);
            add::<4>(
                &predicted,
                &back,
                &mut candidate.rebuilt.luma,
                16,
                4 * x,
                4 * y,
            );
        }
        candidate.distortion += squared(&work.source.luma, &candidate.rebuilt.luma);
        candidate
    }

    fn intra_blocks(&self, work: &Work, chroma: &(u8, Chroma), large: bool) -> Candidate {
        let mut canvas = Canvas([0; 32 * 17]);
        let stride = self.setting.mb_width * 16;
        let at = work.row * 16 * stride + work.column * 16;
        let samples = &self.rebuilt[0];
        if work.around.above.is_some() {
            let start = at - stride;
            let right = if work.around.above_right.is_some() {
                24
            } else {
                16
            };
            canvas.0[1..1 + right].copy_from_slice(&samples[start..start + right]);
            if work.column > 0 {
                canvas.0[0] = samples[start - 1];
            }
        }
        if work.column > 0 {
            for y in 0..16 {
                canvas.0[32 * (1 + y)] = samples[at + y * stride - 1];
            }
        }
        let mut candidate = self.intra_candidate(Kind::IntraBlocks, chroma);
        candidate.macroblock.info.large_transform = large;
        if large {
            for quarter in 0..4 {
                self.intra_block::<8, 64, 16>(work, &mut canvas, &mut candidate, quarter);
            }
        } else {
            for block in 0..16 {
                self.intra_block::<4, 16, 8>(work, &mut canvas, &mut candidate, block);
            }
        }
        candidate.rebuilt.luma = canvas.luma();
        candidate.distortion += squared(&work.source.luma, &candidate.rebuilt.luma);
        candidate
    }

    /// Chooses the mode of a block of `N` x `N` samples, and rebuilds it.
    fn intra_block<const N: usize, const SIZE: usize, const ABOVE: usize>(
        &self,
        work: &Work,
        canvas: &mut Canvas,
        candidate: &mut Candidate,
        number: usize,
    ) {
        let [x, y] = ORDER[number * SIZE / 16];
        let at = [4 * x, 4 * y];
        let mut around = canvas.around::<N, ABOVE>(work, at);
        if N == 8 {
            around.smooth();
        }
        let info = &mut candidate.macroblock.info;
        let expected = work.around.expected_mode(info, x, y);
        let source: [u8; SIZE] =
            std::array::from_fn(|i| work.source.luma[16 * (at[1] + i / N) + at[0] + i % N]);
        let lambda = LAMBDA[self.setting.qp as usize];
        let mut best = (u32::MAX, 0, [0; SIZE]);
        for mode in (0..9).filter(|&m| around.allows(m)) {
            let predicted: [u8; SIZE] = around.predict(mode);
            let rate = (lambda * if mode == expected { 1 } else { 4 }) >> 4;
            let mut wide = [0; 128];
            for (to, from) in wide
                .as_chunks_mut::<16>()
                .0
                .iter_mut()
                .zip(predicted.as_chunks::<N>().0)
            {
                to[..N].copy_from_slice(from);
            }
            let limit = best.0.saturating_sub(rate);
            let cost = rate + satd_rows::<N>(&source, N, &wide, N, limit);
            if cost < best.0 {
                best = (cost, mode, predicted);
            }
        }
        let (_, mode, predicted) = best;
        for row in y..y + N / 4 {
            info.modes[4 * row + x..][..N / 4].fill(mode);
        }
        let mut rebuilt = [0; SIZE];
        let levels = &mut candidate.macroblock.levels.luma[number * SIZE..][..SIZE];
        let coded = if N == 8 {
            self.code_8x8(
                &source,
                &predicted,
                N,
                [0, 0],
                ROUND_INTRA,
                levels,
                &mut rebuilt,
            )
        } else {
            self.code_4x4(
                &source,
                &predicted,
                N,
                [0, 0],
                ROUND_INTRA,
                levels,
                &mut rebuilt,
            )
        };
        if coded {
            info.coded |= if N == 8 { 0x33 } else { 1 } << (4 * y + x);
            info.luma_pattern |= 1 << (y / 2 * 2 + x / 2);
        }
        canvas.put::<N>(at, &rebuilt);
    }

    // ---- Residuals ----

    /// Transforms, quantises and rebuilds a 4x4 block at (`x`, `y`) of blocks of samples with rows of
    /// `stride`. False if nothing is sent of it.
    #[allow(clippy::too_many_arguments)]
    fn code_4x4(
        &self,
        source: &[u8],
        predicted: &[u8],
        stride: usize,
        [x, y]: [usize; 2],
        round: i32,
        levels: &mut [i16],
        rebuilt: &mut [u8],
    ) -> bool {
        let mut block = residual(source, predicted, stride, x, y);
        forward_4x4(&mut block);
        let mut quantised = [0; 16];
        let coded = quantise(&block, &self.luma.small, round, &mut quantised);
        let mut back = [0; 16];
        if coded {
            scan(&quantised, &SCAN_4X4, levels);
            back = std::array::from_fn(|i| i32::from(quantised[i]) * self.luma.small.down[i]);
            inverse_4x4(&mut back);
        }
        add::<4>(predicted, &back, rebuilt, stride, x, y);
        coded
    }

    #[allow(clippy::too_many_arguments)]
    fn code_8x8(
        &self,
        source: &[u8],
        predicted: &[u8],
        stride: usize,
        [x, y]: [usize; 2],
        round: i32,
        levels: &mut [i16],
        rebuilt: &mut [u8],
    ) -> bool {
        let mut block = [0; 64];
        for (row, to) in block.as_chunks_mut::<8>().0.iter_mut().enumerate() {
            let at = (y + row) * stride + x;
            for ((to, a), b) in to.iter_mut().zip(&source[at..]).zip(&predicted[at..]) {
                *to = i16::from(*a) - i16::from(*b);
            }
        }
        forward_8x8(&mut block);
        let mut quantised = [0; 64];
        let coded = quantise(&block, &self.luma.large, round, &mut quantised);
        let mut back = [0; 64];
        if coded {
            scan(&quantised, &SCAN_8X8, levels);
            back = std::array::from_fn(|i| {
                scaled_8x8(i32::from(quantised[i]) * self.luma.large.down[i])
            });
            inverse_dct_8x8(&mut back);
        }
        add::<8>(predicted, &back, rebuilt, stride, x, y);
        coded
    }

    fn code_chroma(&self, work: &Work, predicted: &[[u8; 64]; 2], round: i32) -> Chroma {
        let mut chroma = Chroma {
            dc: [[0; 4]; 2],
            ac: [[[0; 16]; 4]; 2],
            dc_coded: [false; 2],
            coded: [0; 2],
            rebuilt: *predicted,
            distortion: 0,
        };
        let down = &self.chroma.small.down;
        let mut dcs = [[0; 4]; 2];
        let mut quantised = [[[0; 16]; 4]; 2];
        for plane in 0..2 {
            let mut dc = [0; 4];
            for n in 0..4 {
                let (x, y) = (n % 2 * 4, n / 2 * 4);
                let mut block = residual(&work.source.chroma[plane], &predicted[plane], 8, x, y);
                forward_4x4(&mut block);
                dc[n] = i32::from(block[0]);
                block[0] = 0;
                if quantise(&block, &self.chroma.small, round, &mut quantised[plane][n]) {
                    chroma.coded[plane] |= 1 << n;
                }
            }
            dcs[plane] = hadamard_2x2(dc).map(|v| quantise_dc(v, 1, &self.chroma, round));
            chroma.dc_coded[plane] = dcs[plane] != [0; 4];
        }
        let rebuild = |with_ac: bool| {
            let mut rebuilt = *predicted;
            for plane in 0..2 {
                let dc = hadamard_2x2(dcs[plane].map(i32::from));
                for n in 0..4 {
                    let mut back = [0; 16];
                    if with_ac {
                        back = std::array::from_fn(|i| i32::from(quantised[plane][n][i]) * down[i]);
                    }
                    back[0] = (dc[n] * down[0]) >> 1;
                    inverse_4x4(&mut back);
                    let (x, y) = (n % 2 * 4, n / 2 * 4);
                    add::<4>(&predicted[plane], &back, &mut rebuilt[plane], 8, x, y);
                }
            }
            let distortion = (0..2)
                .map(|p| squared(&work.source.chroma[p], &rebuilt[p]))
                .sum::<u32>();
            (rebuilt, distortion)
        };
        chroma.dc = dcs;
        if chroma.pattern() == 0 {
            chroma.distortion = (0..2)
                .map(|p| squared(&work.source.chroma[p], &predicted[p]))
                .sum();
            return chroma;
        }
        (chroma.rebuilt, chroma.distortion) = rebuild(true);
        if chroma.pattern() == 2 {
            // A few small AC coefficients cost more than they are worth.
            let (plain, distortion) = rebuild(false);
            let mut cost = Cost {
                states: self.coder.states,
                bits: 0,
            };
            for (plane, blocks) in quantised.iter().enumerate() {
                for (n, block) in blocks.iter().enumerate() {
                    scan(block, &SCAN_4X4, &mut chroma.ac[plane][n]);
                    if chroma.coded[plane] >> n & 1 != 0 {
                        cost.bits += 256;
                        write_levels(&mut cost, CHROMA_AC, &chroma.ac[plane][n][1..]);
                    }
                }
            }
            if self.price_of(distortion, 0) <= self.price_of(chroma.distortion, cost.bits + 512) {
                (chroma.rebuilt, chroma.distortion) = (plain, distortion);
                chroma.coded = [0; 2];
                chroma.ac = [[[0; 16]; 4]; 2];
            }
        }
        chroma
    }

    /// Fills in the luma of an inter macroblock with either transform.
    fn code_luma(&self, work: &Work, predicted: &[u8; 256], large: bool, to: &mut Candidate) {
        let Macroblock { info, levels } = &mut to.macroblock;
        info.large_transform = large;
        for quarter in 0..4 {
            let (x, y) = (quarter % 2 * 8, quarter / 2 * 8);
            let levels = &mut levels.luma[64 * quarter..][..64];
            let source = &work.source.luma;
            let rebuilt = &mut to.rebuilt.luma;
            let mut coded = 0;
            let before = squared_8x8(source, predicted, x, y);
            let worth = if large {
                if self.code_8x8(source, predicted, 16, [x, y], ROUND_INTER, levels, rebuilt) {
                    coded = 0x33;
                }
                let after = squared_8x8(source, rebuilt, x, y);
                coded != 0 && self.worth(LUMA_8X8, levels, before, after)
            } else {
                let mut cost = Cost {
                    states: self.coder.states,
                    bits: 0,
                };
                for (n, levels) in levels.as_chunks_mut::<16>().0.iter_mut().enumerate() {
                    let (bx, by) = (n % 2, n / 2);
                    let at = [x + 4 * bx, y + 4 * by];
                    if self.code_4x4(source, predicted, 16, at, ROUND_INTER, levels, rebuilt) {
                        coded |= 1 << (4 * by + bx);
                        write_levels(&mut cost, LUMA_4X4, levels);
                    }
                }
                let after = squared_8x8(source, rebuilt, x, y);
                coded != 0 && self.price_of(before, 0) > self.price_of(after, cost.bits + 512)
            };
            if worth {
                info.coded |= coded << (y + x / 4);
                info.luma_pattern |= 1 << quarter;
                continue;
            }
            levels.fill(0);
            for row in y..y + 8 {
                rebuilt[16 * row + x..][..8].copy_from_slice(&predicted[16 * row + x..][..8]);
            }
        }
        if info.luma_pattern == 0 {
            info.large_transform = false;
        }
        to.distortion += squared(&work.source.luma, &to.rebuilt.luma);
    }

    // ---- Prediction from the frame before ----

    /// The prediction of a whole macroblock with the vectors in `info`.
    fn compensated(
        &self,
        work: &Work,
        reference: &Reference,
        shape: Shape,
        vectors: &[Vector; 16],
    ) -> Samples {
        let mut out = Samples {
            luma: [0; 256],
            chroma: [[0; 64]; 2],
        };
        for &[x, y, width, height] in shape.parts() {
            let vector = vectors[4 * y + x];
            let at = [16 * work.column + 4 * x, 16 * work.row + 4 * y].map(|v| v as i32);
            let luma = &mut out.luma[16 * 4 * y + 4 * x..];
            if width == 4 {
                reference.luma::<16>(at, 4 * height, vector, luma);
            } else {
                reference.luma::<8>(at, 4 * height, vector, luma);
            }
            for (plane, chroma) in out.chroma.iter_mut().enumerate() {
                let to = &mut chroma[8 * 2 * y + 2 * x..];
                reference.chroma(plane, at, [4 * width, 4 * height], vector, to);
            }
        }
        out
    }

    fn choose_predicted(&self, work: &Work, reference: &Reference) -> Candidate {
        // As the macroblocks around it suggest and nothing else sent: most of them, often.
        let expected = work.around.skipped();
        let at = [16 * work.column as i32, 16 * work.row as i32];
        let mut skipped = None;
        if reference.covers(at, [16; 2], expected) {
            let vectors = [expected; 16];
            let predicted = self.compensated(work, reference, Shape::Whole, &vectors);
            let chroma = self.code_chroma(work, &predicted.chroma, ROUND_INTER);
            let mut whole = self.candidate(Kind::Inter(Shape::Whole), &chroma);
            self.code_luma(work, &predicted.luma, false, &mut whole);
            let nothing = whole.macroblock.info.luma_pattern == 0 && chroma.pattern() == 0;
            let mut candidate = Candidate {
                macroblock: Macroblock {
                    info: MbInfo {
                        vectors,
                        ..MbInfo::new(Kind::Skip, self.setting.qp)
                    },
                    levels: Levels::NONE,
                },
                distortion: squared(&work.source.luma, &predicted.luma)
                    + squared(&work.source.chroma[0], &predicted.chroma[0])
                    + squared(&work.source.chroma[1], &predicted.chroma[1]),
                rebuilt: predicted,
            };
            if nothing {
                return candidate;
            }
            let price = self.price(work, &mut candidate);
            skipped = Some((candidate, price));
        }

        let (shapes, cost) = self.motion(work, reference);
        let mut best = skipped;
        let mut consider = |mut candidate: Candidate| {
            let price = self.price(work, &mut candidate);
            let better = best.as_ref().is_none_or(|(_, lowest)| price < *lowest);
            if better {
                best = Some((candidate, price));
            }
            better
        };
        for (shape, vectors) in shapes.into_iter().flatten() {
            let predicted = self.compensated(work, reference, shape, &vectors);
            let chroma = self.code_chroma(work, &predicted.chroma, ROUND_INTER);
            for large in [true, false] {
                let mut candidate = self.candidate(Kind::Inter(shape), &chroma);
                candidate.macroblock.info.vectors = vectors;
                self.code_luma(work, &predicted.luma, large, &mut candidate);
                // Where one transform makes a shape no better, the other hardly ever does.
                if !consider(candidate) {
                    break;
                }
            }
        }
        let limit = best.as_ref().map_or(u64::MAX, |(_, lowest)| *lowest);
        if best.is_none() || self.intra_may_pay(work, cost) {
            let (candidate, price) = self.choose_intra(work, limit);
            if price < limit {
                return candidate;
            }
        }
        // Without another candidate the limit is out of reach.
        best.map_or_else(|| self.choose_intra(work, u64::MAX).0, |(found, _)| found)
    }

    /// Whether a macroblock whose prediction from another frame costs `cost` (in transformed
    /// differences) may be cheaper without it.
    fn intra_may_pay(&self, work: &Work, cost: u32) -> bool {
        let edges: Edges<16, 16> = self.edges(work, 0);
        let lowest = (0..4)
            .filter_map(|mode| predict_16x16(&edges, mode))
            .map(|predicted| satd_rows::<16>(&work.source.luma, 16, &predicted, 16, u32::MAX))
            .min();
        // Blocks predicted one by one often come out lower than this.
        lowest.is_some_and(|lowest| lowest / 8 * 5 < cost)
    }

    /// Looks for the best vectors. Returns the shapes worth a closer look, and the lowest cost in
    /// transformed differences.
    #[allow(clippy::type_complexity)]
    fn motion(
        &self,
        work: &Work,
        reference: &Reference,
    ) -> ([Option<(Shape, [Vector; 16])>; 2], u32) {
        let width = self.setting.mb_width;
        let stride = 16 * width;
        let lambda = LAMBDA[self.setting.qp as usize];
        let count = width * self.setting.mb_height;
        let farthest = match count {
            0..=99 => 255,
            100..=396 => 511,
            397..=1620 => 1023,
            _ => 2047,
        };
        let search = |info: &MbInfo, shape: Shape, part: [usize; 4]| {
            let [x, y, w, h] = part;
            let at = [16 * work.column + 4 * x, 16 * work.row + 4 * y];
            Search {
                source: &self.setting.source[0][at[1] * stride + at[0]..],
                stride,
                reference,
                at: at.map(|v| v as i32),
                size: [4 * w, 4 * h],
                predictor: work.around.predicted(info, shape, part),
                lambda,
                farthest,
            }
        };
        let bits = |n: u32| (lambda * n) >> 4;

        let mut guesses = [[0; 2]; 6];
        let mut known = 0;
        let mut guess = |vector: Option<Vector>| {
            if let Some(vector) = vector {
                guesses[known] = vector;
                known += 1;
            }
        };
        let around = &work.around;
        guess(around.left.map(|mb| mb.vectors[3]));
        guess(around.above.map(|mb| mb.vectors[12]));
        guess(around.above_right.map(|mb| mb.vectors[12]));
        let n = work.row * width + work.column;
        guess(self.setting.before.get(n).map(|mb| mb.vectors[5]));
        if work.column + 1 < width {
            guess(self.setting.before.get(n + 1).map(|mb| mb.vectors[4]));
        }
        guess(self.setting.before.get(n + width).map(|mb| mb.vectors[1]));
        let guesses = &guesses[..known];

        let empty = MbInfo::new(Kind::Inter(Shape::Whole), self.setting.qp);
        let whole: Found = search(&empty, Shape::Whole, [0, 0, 4, 4]).run(guesses, true);
        let one = (Shape::Whole, [whole.vector; 16]);
        let cost = whole.cost + bits(1);

        let split = |shape: Shape, guesses: &dyn Fn(usize) -> [Vector; 2], overhead: u32| {
            let mut info = empty;
            let mut cost = bits(overhead);
            for (n, part) in shape.parts().iter().enumerate() {
                let found = search(&info, shape, *part).run(&guesses(n), false);
                info.set_vector(*part, found.vector);
                cost += found.cost;
            }
            (info.vectors, cost)
        };
        let (quarters, quarters_cost) = split(Shape::Quarters, &|_| [whole.vector; 2], 6);
        let mut best = (Shape::Quarters, quarters, quarters_cost);
        if quarters_cost < cost + cost / 16 {
            let at = |n: usize| quarters[[0, 2, 8, 10][n]];
            for (shape, pairs) in [
                (Shape::Rows, [[0, 1], [2, 3]]),
                (Shape::Columns, [[0, 2], [1, 3]]),
            ] {
                let (vectors, cost) = split(shape, &|n| pairs[n].map(at), 3);
                if cost < best.2 {
                    best = (shape, vectors, cost);
                }
            }
        }
        let close = |a: u32, b: u32| a < b + b / 16;
        let lowest = cost.min(best.2);
        let parts = close(best.2, cost).then_some((best.0, best.1));
        ([close(cost, best.2).then_some(one), parts], lowest)
    }
}

fn residual(source: &[u8], predicted: &[u8], stride: usize, x: usize, y: usize) -> [i16; 16] {
    let mut block = [0; 16];
    for (row, to) in block.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let at = (y + row) * stride + x;
        let (a, b) = (&source[at..][..4], &predicted[at..][..4]);
        for i in 0..4 {
            to[i] = i16::from(a[i]) - i16::from(b[i]);
        }
    }
    block
}

/// Writes `predicted` plus `back`, a block of `N` x `N` at (`x`, `y`), to `out`.
#[inline(always)]
fn add<const N: usize>(
    predicted: &[u8],
    back: &[i32],
    out: &mut [u8],
    stride: usize,
    x: usize,
    y: usize,
) {
    for (row, back) in back.as_chunks::<N>().0.iter().enumerate() {
        let at = (y + row) * stride + x;
        let (from, to) = (&predicted[at..][..N], &mut out[at..][..N]);
        for i in 0..N {
            to[i] = (i32::from(from[i]) + back[i]).clamp(0, 255) as u8;
        }
    }
}

fn squared_8x8(a: &[u8; 256], b: &[u8; 256], x: usize, y: usize) -> u32 {
    (y..y + 8)
        .map(|row| squared(&a[16 * row + x..][..8], &b[16 * row + x..][..8]))
        .sum()
}

/// Puts levels in the order they are sent in.
fn scan(levels: &[i16], order: &[u8], out: &mut [i16]) {
    for (to, &from) in out.iter_mut().zip(order) {
        *to = levels[usize::from(from)];
    }
}
