//! CABAC (9.3): the arithmetic coder, and a stand-in for it that only adds up what coding costs.

use crate::h264::decode::tables::{
    initial_contexts, ContextVariable, LevelCounts, ResidualContexts, LAST_INC_8X8, LEVEL_U_COFF,
    SIGNIFICANT_INC_8X8_FRAME,
};

/// Contexts from here on are for interlaced video and 4:4:4.
const CONTEXTS: usize = 460;

/// The context variables that the encoder needs.
pub(super) type States = [ContextVariable; CONTEXTS];

pub(super) fn initial_states(qp: i32, intra: bool) -> States {
    let all = initial_contexts(qp, intra, 0);
    std::array::from_fn(|i| all[i])
}

/// What takes the bins of the syntax elements.
pub(super) trait Bins {
    fn bin(&mut self, context: usize, bin: bool);
    /// `count` (at most 16) bins that are as likely 0 as 1, the highest bit first.
    fn bypass(&mut self, bits: u32, count: u32);
    /// end_of_slice_flag, or the bin of mb_type that says I_PCM.
    fn terminate(&mut self, end: bool);
}

/// Writes the arithmetic code.
#[derive(Clone)]
pub(super) struct Coder {
    pub(super) states: States,
    /// Where the interval starts: ten bits, above which `queued` bits wait to become bytes. The bit
    /// above those is a carry.
    low: u64,
    range: u32,
    /// It starts at -1, because the first bit is always 0 and not sent.
    queued: i32,
    bytes: Vec<u8>,
}

impl Coder {
    /// Goes on after `bytes`.
    pub(super) fn new(states: States, bytes: Vec<u8>) -> Self {
        Coder {
            states,
            low: 0,
            range: 510,
            queued: -1,
            bytes,
        }
    }

    /// How many bits have been written, not counting the few that the interval still stands for.
    pub(super) fn len(&self) -> i64 {
        self.bytes.len() as i64 * 8 + i64::from(self.queued)
    }

    #[inline(always)]
    fn shift(&mut self, by: u32) {
        self.low <<= by;
        self.queued += by as i32;
        if self.queued >= 32 {
            self.emit();
        }
    }

    fn emit(&mut self) {
        while self.queued >= 8 {
            let out = self.low >> (self.queued + 2);
            self.low &= (1 << (self.queued + 2)) - 1;
            self.queued -= 8;
            if out >> 8 != 0 {
                // The carry goes through all 255s.
                for byte in self.bytes.iter_mut().rev() {
                    *byte = byte.wrapping_add(1);
                    if *byte != 0 {
                        break;
                    }
                }
            }
            self.bytes.push(out as u8);
        }
    }

    /// Ends the code after `terminate(true)`. The last bit is 1, which serves as the stop bit of the
    /// slice; the rest of the last byte is zero.
    pub(super) fn finish(mut self) -> (States, Vec<u8>) {
        // Three bits of the window are still to be sent. The others are zero.
        self.low |= 1 << 7;
        self.shift(3);
        let padding = (8 - self.queued.rem_euclid(8)) % 8;
        self.shift(padding as u32);
        self.emit();
        (self.states, self.bytes)
    }
}

impl Bins for Coder {
    #[inline(always)]
    fn bin(&mut self, context: usize, bin: bool) {
        // EncodeDecision (9.3.4.2). The less likely bin has the upper part of the interval.
        let variable = &mut self.states[context];
        let upper = u32::from(variable.cod_i_range_lps((self.range >> 6) as usize & 3));
        let lower = self.range - upper;
        if bin == variable.val_mps() {
            self.range = lower;
        } else {
            self.low += u64::from(lower);
            self.range = upper;
        }
        variable.update(bin);
        // RenormE (9.3.4.3): the range has nine bits again.
        let by = self.range.leading_zeros() - (u32::BITS - 9);
        self.range <<= by;
        self.shift(by);
    }

    #[inline]
    fn bypass(&mut self, bits: u32, count: u32) {
        self.low <<= count;
        self.low += u64::from(bits) * u64::from(self.range);
        self.queued += count as i32;
        if self.queued >= 32 {
            self.emit();
        }
    }

    fn terminate(&mut self, end: bool) {
        self.range -= 2;
        if end {
            self.low += u64::from(self.range);
            self.range = 2;
        }
        let by = self.range.leading_zeros() - 23;
        self.range <<= by;
        self.shift(by);
    }
}

/// What a bin costs in 1/256 bits, by probability state: the more likely one and the other one.
#[rustfmt::skip]
const LIKELY: [u16; 64] = [
    256, 238, 221, 206, 192, 180, 168, 157, 148, 139, 130, 122,
    115, 108, 102, 96, 90, 85, 80, 76, 72, 68, 64, 60,
    57, 54, 51, 48, 46, 43, 41, 39, 37, 35, 33, 31,
    29, 28, 26, 25, 24, 22, 21, 20, 19, 18, 17, 16,
    15, 15, 14, 13, 12, 12, 11, 11, 10, 10, 9, 9,
    8, 8, 7, 7,
];
#[rustfmt::skip]
const UNLIKELY: [u16; 64] = [
    256, 275, 294, 314, 333, 352, 371, 391, 410, 429, 448, 468,
    487, 506, 525, 545, 564, 583, 602, 622, 641, 660, 679, 699,
    718, 737, 756, 776, 795, 814, 833, 853, 872, 891, 910, 930,
    949, 968, 987, 1007, 1026, 1045, 1064, 1084, 1103, 1122, 1141, 1161,
    1180, 1199, 1218, 1238, 1257, 1276, 1295, 1315, 1334, 1353, 1372, 1392,
    1411, 1430, 1449, 1469,
];

/// The same by `ContextVariable::likelihood`.
static COSTS: [u16; 128] = {
    let mut costs = [0; 128];
    let mut i = 0;
    while i < 64 {
        costs[63 - i] = UNLIKELY[i];
        costs[64 + i] = LIKELY[i];
        i += 1;
    }
    costs
};

/// What `bin` costs in `state`, in 1/256 bits.
#[inline(always)]
pub(super) fn cost_of(state: ContextVariable, bin: bool) -> u32 {
    COSTS[state.likelihood(bin) & 127].into()
}

/// Adds up the cost of bins instead of writing them.
#[derive(Clone)]
pub(super) struct Cost {
    pub(super) states: States,
    /// In 1/256 bits.
    pub(super) bits: u32,
}

impl Bins for Cost {
    #[inline(always)]
    fn bin(&mut self, context: usize, bin: bool) {
        let state = &mut self.states[context];
        self.bits += cost_of(*state, bin);
        state.update(bin);
    }

    #[inline(always)]
    fn bypass(&mut self, _: u32, count: u32) {
        self.bits += count << 8;
    }

    /// Next to nothing.
    #[inline(always)]
    fn terminate(&mut self, _: bool) {}
}

/// An Exp-Golomb code of order `k` in bypass bins (9.3.2.3).
fn write_golomb(out: &mut impl Bins, mut value: u32, mut k: u32) {
    while value >= 1 << k {
        out.bypass(1, 1);
        value -= 1 << k;
        k += 1;
    }
    out.bypass(0, 1);
    if k > 16 {
        out.bypass(value >> 16, k - 16);
        value &= 0xFFFF;
        k = 16;
    }
    out.bypass(value, k);
}

/// One component of a motion vector difference. `base` is 40 across and 47 down, `around` the sum
/// of the magnitudes to the left and above.
pub(super) fn write_mvd(out: &mut impl Bins, base: usize, around: u32, value: i32) {
    let first = match around {
        0..=2 => 0,
        3..=32 => 1,
        _ => 2,
    };
    let magnitude = value.unsigned_abs();
    out.bin(base + first, magnitude != 0);
    if magnitude == 0 {
        return;
    }
    for n in 1..9.min(magnitude) {
        out.bin(base + 2 + n.min(4) as usize, true);
    }
    if magnitude < 9 {
        out.bin(base + 2 + magnitude.min(4) as usize, false);
    } else {
        write_golomb(out, magnitude - 9, 3);
    }
    out.bypass(u32::from(value < 0), 1);
}

/// The kinds of blocks that have contexts of their own (ctxBlockCat).
pub(super) const LUMA_DC: usize = 0;
pub(super) const LUMA_AC: usize = 1;
pub(super) const LUMA_4X4: usize = 2;
pub(super) const CHROMA_DC: usize = 3;
pub(super) const CHROMA_AC: usize = 4;
pub(super) const LUMA_8X8: usize = 5;

/// Writes coded_block_flag. `left` and `above` say whether those blocks have coefficients.
#[inline]
pub(super) fn write_coded_block_flag(
    out: &mut impl Bins,
    category: usize,
    [left, above]: [bool; 2],
    coded: bool,
) {
    let context = 85 + 4 * category + usize::from(left) + 2 * usize::from(above);
    out.bin(context, coded);
}

/// Writes the levels of a block, in scan order: residual_block_cabac (7.3.5.3.3) behind
/// coded_block_flag, which is all there is if they are zero. `category` is ctxBlockCat, and `levels` has
/// maxNumCoeff entries. Contexts 9.3.3.1.3, for frame macroblocks and 4:2:0 only; binarisation 9.3.2.3,
/// for which there is `write_golomb`.
pub(super) fn write_levels(out: &mut impl Bins, category: usize, levels: &[i16]) {
    let contexts = ResidualContexts::new(category, false);
    let incs = |position: usize| match category {
        CHROMA_DC => (position.min(2), position.min(2)),
        LUMA_8X8 => (
            usize::from(SIGNIFICANT_INC_8X8_FRAME[position]),
            usize::from(LAST_INC_8X8[position]),
        ),
        _ => (position, position),
    };
    let Some(last) = levels.iter().rposition(|&level| level != 0) else {
        return;
    };

    // The flags stop in front of the last place: a level there needs none.
    for (position, &level) in levels[..levels.len() - 1].iter().enumerate().take(last + 1) {
        let (significant, is_last) = incs(position);
        out.bin(contexts.significant_coeff_flag + significant, level != 0);
        if level != 0 {
            out.bin(
                contexts.last_significant_coeff_flag + is_last,
                position == last,
            );
        }
    }

    let mut counts = LevelCounts::default();
    for &level in levels[..=last].iter().rev().filter(|&&level| level != 0) {
        let minus1 = u32::from(level.unsigned_abs()) - 1;
        let (first, others) = counts.ctx_idx_inc(category);
        // The prefix: a 1 for each up to uCoff, then a 0 if it is less.
        let prefix = minus1.min(LEVEL_U_COFF);
        for bin_idx in 0..(prefix + 1).min(LEVEL_U_COFF) {
            let inc = if bin_idx == 0 { first } else { others };
            out.bin(contexts.coeff_abs_level_minus1 + inc, bin_idx < prefix);
        }
        if prefix == LEVEL_U_COFF {
            write_golomb(out, minus1 - LEVEL_U_COFF, 0);
        }
        out.bypass(u32::from(level < 0), 1);
        counts.add(minus1 == 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::h264::decode::tables::CabacReader;

    /// Numbers that look random but are always the same.
    fn noise(seed: u32) -> impl FnMut() -> u32 {
        let mut state = seed;
        move || {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            state >> 12
        }
    }

    /// Ends the slice, as the decoder finds it.
    fn finished(mut coder: Coder) -> Vec<u8> {
        coder.terminate(true);
        coder.finish().1
    }

    #[test]
    fn the_decoder_gets_the_bins_that_were_coded() {
        for seed in 0..100 {
            let mut next = noise(seed);
            let bins: Vec<_> = (0..3000)
                .map(|_| (next() as usize % 8, next() % 64 < seed % 64))
                .collect();
            let mut coder = Coder::new(initial_states(30, true), Vec::new());
            for &(context, bin) in &bins {
                match context {
                    0 => coder.terminate(false),
                    _ => coder.bin(context * 11, bin),
                }
            }
            let data = finished(coder);
            let mut reader = CabacReader::new(&data, 0);
            let mut contexts = initial_contexts(30, true, 0);
            for &(context, bin) in &bins {
                match context {
                    0 => assert!(!reader.decode_terminate()),
                    _ => assert_eq!(reader.decode_decision(&mut contexts[context * 11]), bin),
                }
            }
            assert!(reader.decode_terminate());
            assert!(reader.at_stop_bit(false) && reader.check().is_ok());
        }
    }

    #[test]
    fn the_decoder_gets_the_levels_that_were_coded() {
        for seed in 0..400 {
            let mut next = noise(seed);
            let mut coder = Coder::new(initial_states(26, true), Vec::new());
            let blocks: Vec<_> = (0..40)
                .map(|_| {
                    let (category, len) =
                        [(0, 16), (1, 15), (2, 16), (3, 4), (4, 15), (5, 64)][next() as usize % 6];
                    let density = next() % 100;
                    // Mostly small ones, and some of every size.
                    let mut levels: Vec<i16> = (0..len)
                        .map(|_| match next() % 100 < density {
                            true => (next() as i16) >> (next() % 16),
                            false => 0,
                        })
                        .collect();
                    if levels.iter().all(|&level| level == 0) {
                        levels[next() as usize % len] =
                            [1, -1, 14, -15, 16, i16::MIN][seed as usize % 6];
                    }
                    (category, levels)
                })
                .collect();
            for (category, levels) in &blocks {
                write_levels(&mut coder, *category, levels);
            }
            let data = finished(coder);
            let mut reader = CabacReader::new(&data, 0);
            let mut contexts = initial_contexts(26, true, 0);
            for (category, levels) in &blocks {
                let (read, count) =
                    reader.residual_block_cabac(&mut contexts, *category, levels.len(), false);
                let expected: Vec<_> = (levels.iter().map(|&level| i32::from(level)).enumerate())
                    .filter(|&(_, level)| level != 0)
                    .collect();
                assert_eq!((read, usize::from(count)), (&expected[..], expected.len()));
            }
            assert!(reader.decode_terminate());
            assert!(reader.at_stop_bit(false) && reader.check().is_ok());
        }
    }

    #[test]
    fn the_decoder_gets_the_vectors_that_were_coded() {
        let values = [
            0, 1, -1, 2, -5, 8, -9, 10, 16, -17, 33, 500, -16384, 16383, 65535, -65536,
        ];
        let mut coder = Coder::new(initial_states(26, false), Vec::new());
        for (i, &value) in values.iter().enumerate() {
            write_mvd(&mut coder, [40, 47][i % 2], i as u32 * 4, value);
        }
        let data = finished(coder);
        let mut reader = CabacReader::new(&data, 0);
        let mut contexts = initial_contexts(26, false, 0);
        for (i, &value) in values.iter().enumerate() {
            let read = reader.decode_mvd_comp(&mut contexts, [40, 47][i % 2], i as u32 * 4);
            assert_eq!(read, value);
        }
        assert!(reader.decode_terminate() && reader.check().is_ok());
    }

    /// What no encoder writes: prefixes without an end.
    #[test]
    fn values_that_are_too_large_are_faults() {
        let ones = |coder: &mut Coder, first: usize, others: usize, count: usize| {
            coder.bin(first, true);
            (1..count).for_each(|_| coder.bin(others, true));
            (0..40).for_each(|_| coder.bypass(1, 1));
        };
        let mut coder = Coder::new(initial_states(26, true), Vec::new());
        // A chroma DC block with all four coefficients.
        for position in [0, 1, 2] {
            coder.bin(105 + 44 + position, true);
            coder.bin(166 + 44 + position, false);
        }
        ones(&mut coder, 227 + 30 + 1, 227 + 30 + 5, 14);
        let data = finished(coder);
        let mut reader = CabacReader::new(&data, 0);
        reader.residual_block_cabac(&mut initial_contexts(26, true, 0), 3, 4, false);
        assert_eq!(reader.check(), Err("a coefficient out of range"));

        let mut coder = Coder::new(initial_states(26, false), Vec::new());
        coder.bin(40, true);
        (1..9).for_each(|n| coder.bin(40 + 2 + n.min(4), true));
        (0..40).for_each(|_| coder.bypass(1, 1));
        let data = finished(coder);
        let mut reader = CabacReader::new(&data, 0);
        reader.decode_mvd_comp(&mut initial_contexts(26, false, 0), 40, 0);
        assert_eq!(reader.check(), Err("a motion vector out of range"));

        let mut coder = Coder::new(initial_states(26, false), Vec::new());
        [54, 58]
            .iter()
            .for_each(|&context| coder.bin(context, true));
        (0..40).for_each(|_| coder.bin(59, true));
        let data = finished(coder);
        let mut reader = CabacReader::new(&data, 0);
        reader.decode_ref_idx(&mut initial_contexts(26, false, 0), 0, 0);
        let expected = Err("a reference index past the end of its list");
        assert_eq!(reader.check(), expected);
    }
}
