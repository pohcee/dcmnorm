//! CABAC parsing (H.264 spec 9.3): the arithmetic decoder, its context variables, and the syntax
//! elements that are coded with it in Main and High profiles.

use crate::h264::decode::cabac_tables::{CABAC_CONTEXT_INIT_I, CABAC_CONTEXT_INIT_PB};
use crate::h264::decode::slice_context::PatternNeighbours;

/// rangeTabLPS (Table 9-44), by pStateIdx and qCodIRangeIdx.
#[rustfmt::skip]
const RANGE_TAB_LPS: [[u8; 4]; 64] = [
    [128, 176, 208, 240], [128, 167, 197, 227], [128, 158, 187, 216], [123, 150, 178, 205],
    [116, 142, 169, 195], [111, 135, 160, 185], [105, 128, 152, 175], [100, 122, 144, 166],
    [ 95, 116, 137, 158], [ 90, 110, 130, 150], [ 85, 104, 123, 142], [ 81,  99, 117, 135],
    [ 77,  94, 111, 128], [ 73,  89, 105, 122], [ 69,  85, 100, 116], [ 66,  80,  95, 110],
    [ 62,  76,  90, 104], [ 59,  72,  86,  99], [ 56,  69,  81,  94], [ 53,  65,  77,  89],
    [ 51,  62,  73,  85], [ 48,  59,  69,  80], [ 46,  56,  66,  76], [ 43,  53,  63,  72],
    [ 41,  50,  59,  69], [ 39,  48,  56,  65], [ 37,  45,  54,  62], [ 35,  43,  51,  59],
    [ 33,  41,  48,  56], [ 32,  39,  46,  53], [ 30,  37,  43,  50], [ 29,  35,  41,  48],
    [ 27,  33,  39,  45], [ 26,  31,  37,  43], [ 24,  30,  35,  41], [ 23,  28,  33,  39],
    [ 22,  27,  32,  37], [ 21,  26,  30,  35], [ 20,  24,  29,  33], [ 19,  23,  27,  31],
    [ 18,  22,  26,  30], [ 17,  21,  25,  28], [ 16,  20,  23,  27], [ 15,  19,  22,  25],
    [ 14,  18,  21,  24], [ 14,  17,  20,  23], [ 13,  16,  19,  22], [ 12,  15,  18,  21],
    [ 12,  14,  17,  20], [ 11,  14,  16,  19], [ 11,  13,  15,  18], [ 10,  12,  15,  17],
    [ 10,  12,  14,  16], [  9,  11,  13,  15], [  9,  11,  12,  14], [  8,  10,  12,  14],
    [  8,   9,  11,  13], [  7,   9,  11,  12], [  7,   9,  10,  12], [  7,   8,  10,  11],
    [  6,   8,   9,  11], [  6,   7,   9,  10], [  6,   7,   8,   9], [  2,   2,   2,   2],
];

/// transIdxLPS (Table 9-45), by pStateIdx.
#[rustfmt::skip]
const TRANS_IDX_LPS: [u8; 64] = [
     0,  0,  1,  2,  2,  4,  4,  5,  6,  7,  8,  9,  9, 11, 11, 12,
    13, 13, 15, 15, 16, 16, 18, 18, 19, 19, 21, 21, 22, 22, 23, 24,
    24, 25, 26, 26, 27, 27, 28, 29, 29, 30, 30, 30, 31, 32, 32, 33,
    33, 33, 34, 34, 35, 35, 35, 36, 36, 36, 37, 37, 37, 38, 38, 63,
];

/// transIdxMPS (Table 9-45).
const fn trans_idx_mps(p_state_idx: u8) -> u8 {
    if p_state_idx < 62 {
        p_state_idx + 1
    } else {
        p_state_idx
    }
}

/// A context variable: `pStateIdx` and `valMPS` of 9.3.1.1 as one number, on the scale that
/// preCtxState has there. 0 to 63 stand for a valMPS of 0 and a pStateIdx that falls from 63 to 0,
/// 64 to 127 for a valMPS of 1 and a pStateIdx that rises from 0 to 63. So the larger it is, the more
/// likely is a 1.
#[derive(Clone, Copy, Default)]
pub struct ContextVariable(u8);

impl ContextVariable {
    const fn new(p_state_idx: u8, val_mps: bool) -> Self {
        ContextVariable(if val_mps {
            64 + p_state_idx
        } else {
            63 - p_state_idx
        })
    }

    /// pStateIdx, 0 to 62.
    const fn p_state_idx(self) -> u8 {
        if self.val_mps() {
            self.0 - 64
        } else {
            63 - self.0
        }
    }

    /// valMPS, the bin that is more likely.
    #[inline(always)]
    pub(in crate::h264) const fn val_mps(self) -> bool {
        self.0 >= 64
    }

    /// How likely `bin` is: 64 + pStateIdx for valMPS, 63 - pStateIdx for the other one.
    #[inline(always)]
    pub(in crate::h264) const fn likelihood(self, bin: bool) -> usize {
        (if bin { self.0 } else { 127 - self.0 }) as usize
    }

    /// codIRangeLPS (9-26), for a `q_cod_i_range_idx` of 0 to 3 (9-25).
    #[inline(always)]
    pub(in crate::h264) fn cod_i_range_lps(self, q_cod_i_range_idx: usize) -> u8 {
        /// Table 9-44 by context variable.
        static BY_VARIABLE: [[u8; 4]; 128] = {
            let mut table = [[0; 4]; 128];
            let mut i = 0;
            while i < 128 {
                table[i] = RANGE_TAB_LPS[ContextVariable(i as u8).p_state_idx() as usize];
                i += 1;
            }
            table
        };
        BY_VARIABLE[usize::from(self.0 & 127)][q_cod_i_range_idx & 3]
    }

    /// The state transition after `bin` was coded with it (9.3.3.2.1.1, Table 9-45).
    #[inline(always)]
    pub(in crate::h264) fn update(&mut self, bin: bool) {
        /// What becomes of each context variable, after a 0 and after a 1.
        static NEXT: [[ContextVariable; 2]; 128] = {
            let mut table = [[ContextVariable(0); 2]; 128];
            let mut i = 0;
            while i < 128 {
                let now = ContextVariable(i as u8);
                table[i] = [now.transition(false), now.transition(true)];
                i += 1;
            }
            table
        };
        *self = NEXT[usize::from(self.0 & 127)][usize::from(bin)];
    }

    /// (9-27)
    const fn transition(self, bin: bool) -> Self {
        let (p_state_idx, val_mps) = (self.p_state_idx(), self.val_mps());
        if bin == val_mps {
            Self::new(trans_idx_mps(p_state_idx), val_mps)
        } else {
            let after = TRANS_IDX_LPS[p_state_idx as usize];
            Self::new(after, val_mps ^ (p_state_idx == 0))
        }
    }
}

/// The context variables of a slice, by ctxIdx.
pub type ContextVariables = [ContextVariable; 1024];

/// The context variables at the start of a slice (9.3.1.1), from m and n in
/// `cabac_tables` and SliceQPY, which counts as 0 if it is negative (10 bits).
/// `cabac_init_idc` is not used in I slices; a value above 2 counts as 2.
pub fn initial_contexts(slice_qp: i32, is_i_slice: bool, cabac_init_idc: u32) -> ContextVariables {
    let table = if is_i_slice {
        &CABAC_CONTEXT_INIT_I
    } else {
        &CABAC_CONTEXT_INIT_PB[cabac_init_idc.min(2) as usize]
    };
    let qp = slice_qp.clamp(0, 51);
    // preCtxState (9-5) is the context variable as it is kept here.
    table.map(|[m, n]| {
        let state = ((i32::from(m) * qp) >> 4) + i32::from(n);
        ContextVariable(state.clamp(1, 126) as u8)
    })
}

/// How far up the registers' nine bits are in their words.
const REGISTER_SHIFT: u32 = 64 - 9;

/// The arithmetic decoding engine (9.3.1.2). Its registers are kept in the highest nine bits of a
/// word: there the highest bit of a renormalised codIRange is always the word's, and renormalising is
/// the same shift for both words.
#[derive(Clone, Copy)]
struct Engine {
    /// codIRange. The bits behind it are zero.
    range: u64,
    /// codIOffset, and behind it bits of the slice that are not read yet.
    offset: u64,
    /// How many of the latter there are. Negative only while some of codIOffset's own are missing.
    ahead: i32,
    /// The byte that follows those bits.
    next: usize,
}

impl Engine {
    /// 9.3.1.2, at byte `at` of `data`.
    fn new(data: &[u8], at: usize) -> Self {
        let mut engine = Engine {
            range: 510 << REGISTER_SHIFT,
            offset: 0,
            ahead: -9,
            // Far enough behind the end to be noticed, if it is there.
            next: at.min(data.len().saturating_add(8)),
        };
        engine.fill(data);
        engine
    }

    /// Appends whole bytes of `data` to the offset, as many as there is room for.
    #[inline(always)]
    fn fill(&mut self, data: &[u8]) {
        let there = match data.get(self.next..).and_then(|rest| rest.first_chunk()) {
            Some(bytes) => u64::from_be_bytes(*bytes),
            None => last_bytes(data, self.next),
        };
        // Bits of a further byte may get in, too. They are the right ones, and are set again later.
        self.offset |= there >> (9 + self.ahead);
        let bytes = (REGISTER_SHIFT as i32 - self.ahead) / 8;
        self.next += bytes as usize;
        self.ahead += 8 * bytes;
    }

    /// RenormD (9.3.3.2.2).
    #[inline(always)]
    fn renormalise(&mut self, data: &[u8]) {
        let by = self.range.leading_zeros();
        self.range <<= by;
        self.offset <<= by;
        self.ahead -= by as i32;
        if self.ahead < 0 {
            self.fill(data);
        }
    }

    /// DecodeDecision (9.3.3.2.1).
    #[inline(always)]
    fn decision(&mut self, data: &[u8], context: &mut ContextVariable) -> bool {
        // codIRange is at least 256, so its highest bit is set and the next two are qCodIRangeIdx.
        let lps = context.cod_i_range_lps((self.range >> 61) as usize & 3);
        let lps = u64::from(lps) << REGISTER_SHIFT;
        let mps = self.range - lps;
        let is_lps = self.offset >= mps;
        let bin = context.val_mps() ^ is_lps;
        context.update(bin);
        if is_lps {
            self.offset -= mps;
            self.range = lps;
        } else {
            self.range = mps;
        }
        self.renormalise(data);
        bin
    }

    /// DecodeBypass (9.3.3.2.3). Instead of doubling codIOffset before it is compared with codIRange,
    /// that is halved: there is no room for a tenth bit.
    #[inline(always)]
    fn bypass(&mut self, data: &[u8]) -> bool {
        if self.ahead < 1 {
            self.fill(data);
        }
        let half = self.range >> 1;
        let bin = self.offset >= half;
        if bin {
            self.offset -= half;
        }
        self.offset <<= 1;
        self.ahead -= 1;
        bin
    }

    /// DecodeTerminate (9.3.3.2.4).
    fn terminate(&mut self, data: &[u8]) -> bool {
        self.range -= 2 << REGISTER_SHIFT;
        if self.offset >= self.range {
            // Nothing may be decoded now before a new start, but the state must still be a valid one.
            self.range += 2 << REGISTER_SHIFT;
            return true;
        }
        self.renormalise(data);
        false
    }

    /// The suffix of an UEGk bin string (9-6) without its sign, for this k. `None` if k goes above
    /// `largest_k`, which is at most 30.
    #[inline]
    fn exp_golomb(&mut self, data: &[u8], mut k: u32, largest_k: u32) -> Option<u32> {
        let mut value = 0;
        while self.bypass(data) {
            value += 1 << k;
            k += 1;
            if k > largest_k {
                return None;
            }
        }
        let rest = (0..k).fold(0, |bits, _| bits << 1 | u32::from(self.bypass(data)));
        Some(value + rest)
    }

    /// How many bits of the data the standard's decoder has read by now.
    fn bits_read(&self) -> u64 {
        (self.next as u64 * 8).wrapping_add_signed(-i64::from(self.ahead))
    }
}

/// Eight bytes of `data` from `at` on, the first one highest. Those behind its end are zero.
#[cold]
fn last_bytes(data: &[u8], at: usize) -> u64 {
    let rest = data.get(at..).unwrap_or(&[]);
    (0..8).fold(0, |word, i| {
        word << 8 | u64::from(rest.get(i).copied().unwrap_or(0))
    })
}

/// The arithmetic decoder (9.3.1.2, 9.3.3.2) for the data of one slice.
pub struct CabacReader<'a> {
    /// The RBSP
    data: &'a [u8],
    engine: Engine,
    /// Coefficients of the last residual block decoded, `(scan_pos,
    /// level)` in scan order: reused so decoding a block neither clears nor
    /// returns a buffer
    residual: [(usize, i32); MAX_RESIDUAL_COEFFS],
    /// A value that no valid stream has was decoded
    fault: Option<&'static str>,
}

impl<'a> CabacReader<'a> {
    /// Initialises the decoding engine (9.3.1.2) at byte `byte_offset` of the
    /// RBSP `data`. Here and later, bytes behind the end of `data` count as
    /// zero, and nothing may panic or overflow.
    pub fn new(data: &'a [u8], byte_offset: usize) -> Self {
        let mut reader = CabacReader {
            data,
            engine: Engine::new(data, byte_offset),
            residual: [(0, 0); MAX_RESIDUAL_COEFFS],
            fault: None,
        };
        reader.check_start();
        reader
    }

    /// Initialises the decoding engine again at `byte_offset`, as behind the
    /// samples of an I_PCM macroblock (9.3.1.2).
    pub fn reinit(&mut self, byte_offset: usize) {
        self.engine = Engine::new(self.data, byte_offset);
        self.check_start();
    }

    /// codIOffset must not be 510 or 511 at the start (9.3.1.2).
    fn check_start(&mut self) {
        if self.engine.offset >= self.engine.range {
            self.note("slice data that no arithmetic coder writes");
        }
    }

    /// Notes a fault, if it is the first one.
    #[cold]
    fn note(&mut self, fault: &'static str) {
        self.fault.get_or_insert(fault);
    }

    /// An error once decoding has used more than 2 bytes past the end of the
    /// data, so the slice is truncated or corrupt. Past the end the reader
    /// supplies zeros, which would otherwise keep decoding macroblocks to
    /// the end of the picture.
    /// Likewise once a value was decoded that can't be: `fault`, which comes first.
    pub fn check(&self) -> Result<(), &'static str> {
        if let Some(fault) = self.fault {
            return Err(fault);
        }
        if self.engine.bits_read() > (self.data.len() as u64 + 2) * 8 {
            return Err("CABAC read past the end of the slice data");
        }
        Ok(())
    }

    /// Whether the last bit read is the stop bit behind the slice's data, as
    /// it is after the end_of_slice_flag of 1 (spec 9.3.1.2), in the last byte
    /// that is not zero. The bits behind it should be zeros, too, but some
    /// streams have slices with the byte's last one set, which is accepted. With
    /// `may_trail` other data may follow, so the byte need not be the last that is not zero.
    pub fn at_stop_bit(&self, may_trail: bool) -> bool {
        // At least the nine bits of the start have been read.
        let last = self.engine.bits_read() - 1;
        let Some((&byte, rest)) = usize::try_from(last / 8)
            .ok()
            .and_then(|at| self.data.get(at..)?.split_first())
        else {
            return false;
        };
        // From the last bit read on: a one, zeros, and any last bit.
        let from_stop_bit = byte << (last % 8);
        let is_stop_bit = match last % 8 {
            7 => from_stop_bit == 0x80,
            n => from_stop_bit & !(1 << n) == 0x80,
        };
        is_stop_bit && (may_trail || rest.iter().all(|&byte| byte == 0))
    }

    /// The byte of the RBSP at which the pcm samples start (7.3.5), that is,
    /// behind pcm_alignment_zero_bits. Only called after `decode_terminate` gave true
    /// for an mb_type of I_PCM.
    pub fn pcm_byte_position(&self) -> usize {
        usize::try_from(self.engine.bits_read().div_ceil(8)).unwrap_or(usize::MAX)
    }

    /// Decodes a bin with its context variable, and updates that (DecodeDecision, 9.3.3.2.1).
    #[inline(always)]
    pub fn decode_decision(&mut self, context: &mut ContextVariable) -> bool {
        self.engine.decision(self.data, context)
    }

    /// Decodes end_of_slice_flag, or the bin of mb_type that says I_PCM (DecodeTerminate,
    /// 9.3.3.2.4).
    pub fn decode_terminate(&mut self) -> bool {
        self.engine.terminate(self.data)
    }
}

/// ctxIdxInc of significant_coeff_flag in 8x8 blocks of frame macroblocks, by
/// levelListIdx (spec Table 9-43).
#[rustfmt::skip]
pub const SIGNIFICANT_INC_8X8_FRAME: [u8; 64] = [
    0, 1, 2, 3, 4, 5, 5, 4, 4, 3, 3, 4, 4, 4, 5, 5,
    4, 4, 4, 4, 3, 3, 6, 7, 7, 7, 8, 9,10, 9, 8, 7,
    7, 6,11,12,13,11, 6, 7, 8, 9,14,10, 9, 8, 6,11,
   12,13,11, 6, 9,14,10, 9,11,12,13,11,14,10,12, 0,
];

/// ctxIdxInc of significant_coeff_flag in 8x8 blocks of field macroblocks
/// (spec Table 9-43).
#[rustfmt::skip]
const SIGNIFICANT_INC_8X8_FIELD: [u8; 64] = [
    0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 7, 7, 7, 8, 4, 5,
    6, 9,10,10, 8,11,12,11, 9, 9,10,10, 8,11,12,11,
    9, 9,10,10, 8,11,12,11, 9, 9,10,10, 8,13,13, 9,
    9,10,10, 8,13,13, 9, 9,10,10,14,14,14,14,14, 0,
];

/// ctxIdxInc of last_significant_coeff_flag in 8x8 blocks (spec Table 9-43).
#[rustfmt::skip]
pub const LAST_INC_8X8: [u8; 64] = [
    0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
    3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4,
    5, 5, 5, 5, 6, 6, 6, 6, 7, 7, 7, 7, 8, 8, 8, 0,
];

/// Upper bound on coefficients in one residual block (8x8 luma).
pub const MAX_RESIDUAL_COEFFS: usize = 64;

/// The first ctxIdx of a block's syntax elements: ctxIdxOffset (Table 9-34) plus
/// ctxIdxBlockCatOffset (Table 9-40).
#[derive(Clone, Copy)]
pub(in crate::h264) struct ResidualContexts {
    pub(in crate::h264) significant_coeff_flag: usize,
    pub(in crate::h264) last_significant_coeff_flag: usize,
    pub(in crate::h264) coeff_abs_level_minus1: usize,
}

impl ResidualContexts {
    /// For this ctxBlockCat, 0 to 5.
    pub(in crate::h264) const fn new(ctx_block_cat: usize, field_coded: bool) -> Self {
        const SIGNIFICANT_CAT_OFFSET: [usize; 5] = [0, 15, 29, 44, 47];
        const LEVEL_CAT_OFFSET: [usize; 5] = [0, 10, 20, 30, 39];
        let (significant, last, level) = match (ctx_block_cat < 5, field_coded) {
            (true, false) => (105, 166, 227),
            (true, true) => (277, 338, 227),
            (false, false) => (402, 417, 426),
            (false, true) => (436, 451, 426),
        };
        let (map_offset, level_offset) = if ctx_block_cat < 5 {
            (
                SIGNIFICANT_CAT_OFFSET[ctx_block_cat],
                LEVEL_CAT_OFFSET[ctx_block_cat],
            )
        } else {
            (0, 0)
        };
        ResidualContexts {
            significant_coeff_flag: significant + map_offset,
            last_significant_coeff_flag: last + map_offset,
            coeff_abs_level_minus1: level + level_offset,
        }
    }
}

/// Counts the levels of a block whose magnitude is 1 and those above, for the contexts of
/// coeff_abs_level_minus1 (9.3.3.1.3).
#[derive(Default)]
pub(in crate::h264) struct LevelCounts {
    equal_to_1: usize,
    greater_than_1: usize,
}

impl LevelCounts {
    /// ctxIdxInc of the first bin (9-23), and of the others of the prefix (9-24).
    #[inline(always)]
    pub(in crate::h264) fn ctx_idx_inc(&self, ctx_block_cat: usize) -> (usize, usize) {
        let first = if self.greater_than_1 != 0 {
            0
        } else {
            (1 + self.equal_to_1).min(4)
        };
        let others = 5 + self.greater_than_1.min(4 - usize::from(ctx_block_cat == 3));
        (first, others)
    }

    #[inline(always)]
    pub(in crate::h264) fn add(&mut self, is_1: bool) {
        self.equal_to_1 += usize::from(is_1);
        self.greater_than_1 += usize::from(!is_1);
    }
}

/// uCoff of coeff_abs_level_minus1 (Table 9-34).
pub(in crate::h264) const LEVEL_U_COFF: u32 = 14;

/// The largest k in the suffix of coeff_abs_level_minus1. Coefficients have at most 8 + bitDepth bits
/// (8.5.12.2), and sums of 16 levels must fit 32 bits.
const LEVEL_LARGEST_K: u32 = 22;

impl CabacReader<'_> {
    /// Decodes a residual block behind its coded_block_flag (residual_block_cabac,
    /// spec 7.3.5.3.3; contexts 9.3.3.1.3, binarisation 9.3.2.3).
    ///
    /// * `cat`: ctxBlockCat (Table 9-42), 0-4 for 4x4 blocks, 5 for 8x8 luma
    /// * `max_coeff`: maxNumCoeff: 16, 15 for AC, 4 for chroma DC (8 in 4:2:2), 64 for 8x8
    /// * `field_coded`: a field macroblock, or one of a field picture, whose
    ///   significance map has contexts of its own (Table 9-34)
    ///
    /// Returns the coefficients that are not zero as (position in the scan,
    /// level) in scan order, and their number. A level far larger than any that
    /// the bit depths allow, or an endless prefix, is a `fault`: "a coefficient out of range".
    pub fn residual_block_cabac(
        &mut self,
        state: &mut ContextVariables,
        cat: usize,
        max_coeff: usize,
        field_coded: bool,
    ) -> (&[(usize, i32)], u8) {
        let at = ResidualContexts::new(cat, field_coded);
        let count = match cat {
            3 => {
                // (9-22): 4 * NumC8x8 coefficients.
                let num_c8x8 = (max_coeff / 4).max(1);
                self.significance_map(state, at, max_coeff, |i| {
                    let inc = (i / num_c8x8).min(2);
                    (inc, inc)
                })
            }
            5 => {
                let significant = if field_coded {
                    &SIGNIFICANT_INC_8X8_FIELD
                } else {
                    &SIGNIFICANT_INC_8X8_FRAME
                };
                self.significance_map(state, at, max_coeff, |i| {
                    (significant[i].into(), LAST_INC_8X8[i].into())
                })
            }
            _ => self.significance_map(state, at, max_coeff, |i| (i, i)),
        };
        if !self.levels(state, at, cat, count) {
            self.note("a coefficient out of range");
        }
        (&self.residual[..count], count as u8)
    }

    /// Decodes significant_coeff_flag and last_significant_coeff_flag, with the ctxIdxInc that `incs`
    /// gives for both by levelListIdx. Puts the positions into `residual` and returns their number.
    #[inline(always)]
    fn significance_map(
        &mut self,
        state: &mut ContextVariables,
        at: ResidualContexts,
        max_coeff: usize,
        incs: impl Fn(usize) -> (usize, usize),
    ) -> usize {
        // A copy can stay in registers.
        let mut engine = self.engine;
        let last_position = max_coeff.min(MAX_RESIDUAL_COEFFS) - 1;
        let mut count = 0;
        let mut ended = false;
        for i in 0..last_position {
            let (significant, last) = incs(i);
            if engine.decision(
                self.data,
                &mut state[at.significant_coeff_flag + significant],
            ) {
                self.residual[count].0 = i;
                count += 1;
                if engine.decision(self.data, &mut state[at.last_significant_coeff_flag + last]) {
                    ended = true;
                    break;
                }
            }
        }
        if !ended {
            // None was the last one, so the one at the end is, and has no flags.
            self.residual[count].0 = last_position;
            count += 1;
        }
        self.engine = engine;
        count
    }

    /// Decodes coeff_abs_level_minus1 and coeff_sign_flag of the `count` coefficients in `residual`,
    /// the last one first. False if one is out of range; it and those before it are then 0.
    #[inline(always)]
    fn levels(
        &mut self,
        state: &mut ContextVariables,
        at: ResidualContexts,
        cat: usize,
        count: usize,
    ) -> bool {
        let mut engine = self.engine;
        let contexts: &mut [ContextVariable; 10] = (&mut state[at.coeff_abs_level_minus1..][..10])
            .try_into()
            .unwrap();
        let mut counts = LevelCounts::default();
        let mut in_range = true;
        for (_, level) in self.residual[..count].iter_mut().rev() {
            let (first, others) = counts.ctx_idx_inc(cat);
            let mut magnitude = 1;
            if engine.decision(self.data, &mut contexts[first]) {
                magnitude = 2;
                while magnitude <= LEVEL_U_COFF && engine.decision(self.data, &mut contexts[others])
                {
                    magnitude += 1;
                }
                if magnitude > LEVEL_U_COFF {
                    let suffix = engine.exp_golomb(self.data, 0, LEVEL_LARGEST_K);
                    in_range &= suffix.is_some();
                    magnitude += suffix.unwrap_or(0);
                }
            }
            counts.add(magnitude == 1);
            let negative = engine.bypass(self.data);
            *level = if negative {
                -(magnitude as i32)
            } else {
                magnitude as i32
            };
        }
        self.engine = engine;
        in_range
    }
}

// ---- CABAC syntax element decoders (spec 9.3.3) ----

/// The bin strings of a syntax element as a binary tree: where each of the two values of a bin leads
/// to, another node or a `LEAF` with the number of its string. The first node is the root.
type BinTree<const N: usize> = [[u8; 2]; N];

const LEAF: u8 = 0x80;

/// The tree for the bin strings of the values 0, 1 and so on.
const fn bin_tree<const N: usize>(strings: [&str; N]) -> BinTree<N> {
    let mut tree = [[0; 2]; N];
    let mut nodes = 1;
    let mut value = 0;
    while value < N {
        let bins = strings[value].as_bytes();
        let mut node = 0;
        let mut bin_idx = 0;
        while bin_idx < bins.len() {
            let to = &mut tree[node][(bins[bin_idx] - b'0') as usize];
            if bin_idx == bins.len() - 1 {
                assert!(*to == 0);
                *to = LEAF | value as u8;
            } else {
                if *to == 0 {
                    *to = nodes;
                    nodes += 1;
                }
                assert!(*to & LEAF == 0);
                node = *to as usize;
            }
            bin_idx += 1;
        }
        value += 1;
    }
    // So every bin leads somewhere.
    assert!(nodes as usize == N - 1);
    tree
}

/// Table 9-36.
#[rustfmt::skip]
static I_MB_TYPE: BinTree<26> = bin_tree([
    "0", "100000", "100001", "100010", "100011", "1001000", "1001001", "1001010", "1001011",
    "1001100", "1001101", "1001110", "1001111", "101000", "101001", "101010", "101011", "1011000",
    "1011001", "1011010", "1011011", "1011100", "1011101", "1011110", "1011111", "11",
]);
/// Table 9-37, P slices. 4 is the prefix of intra macroblocks.
#[rustfmt::skip]
static P_MB_TYPE: BinTree<5> = bin_tree(["000", "011", "010", "001", "1"]);
/// Table 9-37, B slices. 23 is the prefix of intra macroblocks.
#[rustfmt::skip]
static B_MB_TYPE: BinTree<24> = bin_tree([
    "0", "100", "101", "110000", "110001", "110010", "110011", "110100", "110101", "110110",
    "110111", "111110", "1110000", "1110001", "1110010", "1110011", "1110100", "1110101",
    "1110110", "1110111", "1111000", "1111001", "111111", "111101",
]);
/// Table 9-38, P macroblocks.
#[rustfmt::skip]
static P_SUB_MB_TYPE: BinTree<4> = bin_tree(["1", "00", "011", "010"]);
/// Table 9-38, B macroblocks.
#[rustfmt::skip]
static B_SUB_MB_TYPE: BinTree<13> = bin_tree([
    "0", "100", "101", "11000", "11001", "11010", "11011", "111000", "111001", "111010", "111011",
    "11110", "11111",
]);

/// The ctxIdx of bins that `decode_terminate` is for (9.3.1.1).
const TERMINATE: usize = 276;

/// The largest k in the suffix of mvd_l0 and mvd_l1: magnitudes up to 2^16 have a smaller one.
const MVD_LARGEST_K: u32 = 15;

impl CabacReader<'_> {
    /// Decodes the bins of a syntax element by its tree. `ctx_idx` gives the ctxIdx for a binIdx and
    /// the bins before it, of which the last is the lowest bit.
    #[inline]
    fn decode_by_tree<const N: usize>(
        &mut self,
        state: &mut ContextVariables,
        tree: &BinTree<N>,
        ctx_idx: impl Fn(u32, u32) -> usize,
    ) -> u32 {
        let (mut node, mut bins, mut bin_idx) = (0, 0, 0);
        loop {
            // 9.3.3.2
            let bin = match ctx_idx(bin_idx, bins) {
                TERMINATE => self.decode_terminate(),
                context => self.decode_decision(&mut state[context]),
            };
            node = tree[usize::from(node)][usize::from(bin)];
            if node & LEAF != 0 {
                return (node & !LEAF).into();
            }
            bins = bins << 1 | u32::from(bin);
            bin_idx += 1;
        }
    }

    /// Decode mb_skip_flag (spec 9.3.3.1.1.1).
    /// `left_skip`, `top_skip`: whether left/top MB was skipped.
    /// `is_b_slice`: true for B-slices (uses different context base).
    pub fn decode_mb_skip(
        &mut self,
        state: &mut ContextVariables,
        left_skip: bool,
        top_skip: bool,
        is_b_slice: bool,
    ) -> bool {
        let mut ctx = 0usize;
        if !left_skip {
            ctx += 1;
        }
        if !top_skip {
            ctx += 1;
        }
        let base = if is_b_slice { 24 } else { 11 };
        self.decode_decision(&mut state[base + ctx])
    }

    /// Decodes mb_type of an I slice (binarisation 9.3.2.5, Table 9-36;
    /// contexts 9.3.3.1.1.3 and 9.3.3.1.2, Table 9-39). Returns the number in Table 7-11: 0 is I_NxN,
    /// 1-24 are Intra_16x16, 25 is I_PCM.
    /// `left_not_nxn`, `top_not_nxn`: whether that neighbour is available and its type not I_NxN.
    pub fn decode_i_mb_type(
        &mut self,
        state: &mut ContextVariables,
        left_not_nxn: bool,
        top_not_nxn: bool,
    ) -> u32 {
        let first = usize::from(left_not_nxn) + usize::from(top_not_nxn);
        self.decode_by_tree(state, &I_MB_TYPE, |bin_idx, bins| {
            let inc = match bin_idx {
                0 => first,
                1 => return TERMINATE,
                2 => 3,
                3 => 4,
                // b3 is the last bin, and then the one before.
                4 => 6 - (bins & 1) as usize,
                5 => 7 - (bins >> 1 & 1) as usize,
                _ => 7,
            };
            3 + inc
        })
    }

    /// Decodes the suffix of mb_type for an intra macroblock in a P or B slice: the same bins with
    /// other contexts, from `offset` on.
    fn decode_intra_suffix(&mut self, state: &mut ContextVariables, offset: usize) -> u32 {
        self.decode_by_tree(state, &I_MB_TYPE, |bin_idx, bins| {
            let inc = match bin_idx {
                0 => 0,
                1 => return TERMINATE,
                2 => 1,
                3 => 2,
                4 => 3 - (bins & 1) as usize,
                _ => 3,
            };
            offset + inc
        })
    }

    /// Decodes mb_type of a P slice (9.3.2.5, Table 9-37; contexts Table 9-39, 9.3.3.1.2).
    /// Returns the number in Table 7-13 (0-3), or for an intra macroblock 5
    /// plus the number in Table 7-11.
    pub fn decode_p_mb_type(&mut self, state: &mut ContextVariables) -> u32 {
        let prefix = self.decode_by_tree(state, &P_MB_TYPE, |bin_idx, bins| match bin_idx {
            0 => 14,
            1 => 15,
            _ => 16 + (bins & 1) as usize,
        });
        match prefix {
            4 => 5 + self.decode_intra_suffix(state, 17),
            mb_type => mb_type,
        }
    }

    /// Decodes mb_type of a B slice (9.3.2.5, Table 9-37; contexts 9.3.3.1.1.3, 9.3.3.1.2, Table
    /// 9-39). Returns the number in Table 7-14 (0-22), or for an intra
    /// macroblock 23 plus the number in Table 7-11.
    /// `left_not_direct`, `top_not_direct`: whether that neighbour is
    /// available and its type neither B_Skip nor B_Direct_16x16.
    pub fn decode_b_mb_type(
        &mut self,
        state: &mut ContextVariables,
        left_not_direct: bool,
        top_not_direct: bool,
    ) -> u32 {
        let first = 27 + usize::from(left_not_direct) + usize::from(top_not_direct);
        let prefix = self.decode_by_tree(state, &B_MB_TYPE, |bin_idx, bins| match bin_idx {
            0 => first,
            1 => 27 + 3,
            2 => 27 + 5 - (bins & 1) as usize,
            _ => 27 + 5,
        });
        match prefix {
            23 => 23 + self.decode_intra_suffix(state, 32),
            mb_type => mb_type,
        }
    }

    /// Decodes sub_mb_type in a P macroblock (9.3.2.5, Table 9-38; contexts Table 9-39).
    /// Returns the number in Table 7-17.
    pub fn decode_p_sub_mb_type(&mut self, state: &mut ContextVariables) -> u32 {
        self.decode_by_tree(state, &P_SUB_MB_TYPE, |bin_idx, _| 21 + bin_idx as usize)
    }

    /// Decodes sub_mb_type in a B macroblock (9.3.2.5, Table 9-38; contexts
    /// Table 9-39, 9.3.3.1.2). Returns the number in Table 7-18.
    pub fn decode_b_sub_mb_type(&mut self, state: &mut ContextVariables) -> u32 {
        self.decode_by_tree(state, &B_SUB_MB_TYPE, |bin_idx, bins| match bin_idx {
            0 => 36,
            1 => 37,
            2 => 39 - (bins & 1) as usize,
            _ => 39,
        })
    }

    /// Decodes prev_intra4x4_pred_mode_flag and, if it is 0,
    /// rem_intra4x4_pred_mode (or those of 8x8 blocks, which have the same
    /// contexts; Table 9-34, 9.3.2.4), and returns the mode (8.3.1.1).
    /// `pred_mode`: predIntra4x4PredMode.
    pub fn decode_intra4x4_pred_mode(&mut self, state: &mut ContextVariables, pred_mode: u8) -> u8 {
        if self.decode_decision(&mut state[68]) {
            return pred_mode;
        }
        // The lowest bit comes first.
        let rem = (0..3).fold(0, |rem, bit| {
            rem | u8::from(self.decode_decision(&mut state[69])) << bit
        });
        // It leaves out the predicted one.
        rem + u8::from(rem >= pred_mode)
    }

    /// Decodes intra_chroma_pred_mode (9.3.2.2 with cMax 3; contexts 9.3.3.1.1.8).
    /// `left_mode`, `top_mode`: the neighbours' modes, 0 for one that is not available, inter or I_PCM.
    pub fn decode_chroma_pred_mode(
        &mut self,
        state: &mut ContextVariables,
        left_mode: u8,
        top_mode: u8,
    ) -> u8 {
        let first = usize::from(left_mode != 0) + usize::from(top_mode != 0);
        let mut mode = 0;
        while mode < 3 {
            let inc = if mode == 0 { first } else { 3 };
            if !self.decode_decision(&mut state[64 + inc]) {
                break;
            }
            mode += 1;
        }
        mode
    }

    /// Decodes the prefix of coded_block_pattern, CodedBlockPatternLuma: bit
    /// n is for 8x8 block n (9.3.2.6; contexts 9.3.3.1.1.4). The neighbour of some blocks is in the
    /// macroblock itself.
    pub fn decode_cbp_luma(
        &mut self,
        state: &mut ContextVariables,
        around: &PatternNeighbours,
    ) -> u8 {
        let [left_0, left_2] = around.left_without_luma;
        let [above_0, above_1] = around.above_without_luma;
        // (9-10)
        let mut coded = |a: bool, b: bool| {
            self.decode_decision(&mut state[73 + usize::from(a) + 2 * usize::from(b)])
        };
        let b0 = coded(left_0, above_0);
        let b1 = coded(!b0, above_1);
        let b2 = coded(left_2, !b0);
        let b3 = coded(!b2, !b1);
        u8::from(b0) | u8::from(b1) << 1 | u8::from(b2) << 2 | u8::from(b3) << 3
    }

    /// Decodes the suffix of coded_block_pattern, CodedBlockPatternChroma, 0
    /// to 2 (9.3.2.6; contexts 9.3.3.1.1.4).
    pub fn decode_cbp_chroma(
        &mut self,
        state: &mut ContextVariables,
        around: &PatternNeighbours,
    ) -> u8 {
        let [left, above] = around.chroma;
        // (9-11)
        if !self
            .decode_decision(&mut state[77 + usize::from(left != 0) + 2 * usize::from(above != 0)])
        {
            return 0;
        }
        let inc = 4 + usize::from(left == 2) + 2 * usize::from(above == 2);
        1 + u8::from(self.decode_decision(&mut state[77 + inc]))
    }

    /// Decodes ref_idx_l0 or ref_idx_l1 (9.3.2.1; contexts 9.3.3.1.1.6).
    /// `left_ref`, `top_ref`: the neighbours' reference indices, -1 for one
    /// that has none. A direct neighbour's counts as 0, and one of a field
    /// macroblock beside a frame macroblock is halved already.
    /// A value above 31 is a `fault`: "a reference index past the end of its list".
    pub fn decode_ref_idx(
        &mut self,
        state: &mut ContextVariables,
        left_ref: i8,
        top_ref: i8,
    ) -> i8 {
        let mut inc = usize::from(left_ref > 0) + 2 * usize::from(top_ref > 0);
        let mut ref_idx = 0;
        while self.decode_decision(&mut state[54 + inc]) {
            inc = if ref_idx == 0 { 4 } else { 5 };
            ref_idx += 1;
            if ref_idx > 31 {
                self.note("a reference index past the end of its list");
                return 0;
            }
        }
        ref_idx
    }

    /// Decodes a component of mvd_l0 or mvd_l1 (UEG3 with signedValFlag 1 and
    /// uCoff 9, 9.3.2.3; contexts 9.3.3.1.1.7).
    /// `ctx_idx_offset`: 40 for the horizontal, 47 for the vertical component.
    /// `abs_mvd_comp`: the sum of the neighbours' magnitudes, absMvdComp.
    /// A value that does not fit 16 bits by far, or an endless prefix, is a
    /// `fault`: "a motion vector out of range".
    pub fn decode_mvd_comp(
        &mut self,
        state: &mut ContextVariables,
        ctx_idx_offset: usize,
        abs_mvd_comp: u32,
    ) -> i32 {
        const U_COFF: u32 = 9;
        let mut inc = usize::from(abs_mvd_comp > 2) + usize::from(abs_mvd_comp > 32);
        let mut magnitude = 0;
        while magnitude < U_COFF && self.decode_decision(&mut state[ctx_idx_offset + inc]) {
            magnitude += 1;
            inc = 2 + magnitude.min(4) as usize;
        }
        if magnitude == 0 {
            return 0;
        }
        if magnitude == U_COFF {
            match self.engine.exp_golomb(self.data, 3, MVD_LARGEST_K) {
                Some(suffix) => magnitude += suffix,
                None => {
                    self.note("a motion vector out of range");
                    return 0;
                }
            }
        }
        if self.engine.bypass(self.data) {
            -(magnitude as i32)
        } else {
            magnitude as i32
        }
    }

    /// Decodes mb_qp_delta (9.3.2.7, Table 9-3; contexts 9.3.3.1.1.5).
    /// `last_qp_delta_nonzero`: whether the previous macroblock in decoding
    /// order has an mb_qp_delta that is not 0.
    /// At most 26 + QpBdOffset / 2 in magnitude (7.4.5), so 64 bins at 10
    /// bits. A corrupt stream must not keep it busy much longer, but a value
    /// out of range must be returned as one: `SliceContext::next_qp` refuses it.
    pub fn decode_mb_qp_delta(
        &mut self,
        state: &mut ContextVariables,
        last_qp_delta_nonzero: bool,
    ) -> i32 {
        /// Stands for 33, which is too much at 10 bits, too.
        const TOO_MUCH: i32 = 65;
        let mut inc = usize::from(last_qp_delta_nonzero);
        let mut mapped = 0;
        while mapped < TOO_MUCH && self.decode_decision(&mut state[60 + inc]) {
            mapped += 1;
            inc = if mapped == 1 { 2 } else { 3 };
        }
        // Table 9-3: 1, -1, 2, -2 and so on.
        if mapped % 2 != 0 {
            (mapped + 1) / 2
        } else {
            -(mapped / 2)
        }
    }

    /// Decode coded_block_flag for a block (spec 9.3.3.1.1.9).
    /// `cat`: block category (0-4 for 4:2:0).
    /// `left_nz`: whether left neighbor has non-zero coefficients.
    /// `top_nz`: whether top neighbor has non-zero coefficients.
    pub fn decode_coded_block_flag(
        &mut self,
        state: &mut ContextVariables,
        cat: usize,
        left_nz: bool,
        top_nz: bool,
    ) -> bool {
        const CBF_BASE: [usize; 6] = [85, 89, 93, 97, 101, 1012];
        let ctx = CBF_BASE[cat] + left_nz as usize + 2 * top_nz as usize;
        self.decode_decision(&mut state[ctx])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Bytes that look random but are always the same.
    fn noise(seed: u32, len: usize) -> Vec<u8> {
        let mut state = seed;
        (0..len)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (state >> 24) as u8
            })
            .collect()
    }

    #[test]
    fn context_variables_start_as_the_standard_says() {
        for (qp, intra, idc) in [
            (-12, true, 0),
            (0, false, 0),
            (26, false, 1),
            (51, false, 7),
        ] {
            let table = match intra {
                true => &CABAC_CONTEXT_INIT_I,
                false => &CABAC_CONTEXT_INIT_PB[(idc as usize).min(2)],
            };
            let contexts = initial_contexts(qp, intra, idc);
            for (context, [m, n]) in contexts.iter().zip(table) {
                // (9-5)
                let pre = ((i32::from(*m) * qp.clamp(0, 51)) >> 4) + i32::from(*n);
                let pre = pre.clamp(1, 126);
                let expected = if pre <= 63 {
                    (63 - pre, false)
                } else {
                    (pre - 64, true)
                };
                assert_eq!((context.p_state_idx().into(), context.val_mps()), expected);
            }
        }
        // ctxIdx 0 has m = 20, n = -15 (Table 9-12).
        let state = |qp| {
            let context = initial_contexts(qp, true, 0)[0];
            (context.p_state_idx(), context.val_mps())
        };
        assert_eq!(state(0), (62, false));
        assert_eq!(state(51), (15, false));
    }

    #[test]
    fn states_change_by_table_9_45() {
        // pStateIdx, transIdxLPS and transIdxMPS from each of its four parts.
        for (from, lps, mps) in [
            (1, 0, 2),
            (9, 7, 10),
            (15, 12, 16),
            (21, 16, 22),
            (40, 29, 41),
            (60, 37, 61),
            (62, 38, 62),
            (63, 63, 63),
        ] {
            for val_mps in [false, true] {
                let mut context = ContextVariable::new(from, val_mps);
                assert_eq!((context.p_state_idx(), context.val_mps()), (from, val_mps));
                context.update(val_mps);
                assert_eq!((context.p_state_idx(), context.val_mps()), (mps, val_mps));
                let mut context = ContextVariable::new(from, val_mps);
                context.update(!val_mps);
                assert_eq!((context.p_state_idx(), context.val_mps()), (lps, val_mps));
            }
        }
        // Only at 0 the other bin becomes the likely one.
        let mut context = ContextVariable::new(0, true);
        context.update(false);
        assert_eq!((context.p_state_idx(), context.val_mps()), (0, false));
    }

    #[test]
    fn ranges_stay_in_their_bounds() {
        for state in 0..=62 {
            for val_mps in [false, true] {
                let context = ContextVariable::new(state, val_mps);
                for cod_i_range in 256..=510 {
                    let q_cod_i_range_idx = (cod_i_range >> 6) & 3;
                    let lps = usize::from(context.cod_i_range_lps(q_cod_i_range_idx));
                    assert_eq!(
                        lps,
                        usize::from(RANGE_TAB_LPS[usize::from(state)][q_cod_i_range_idx])
                    );
                    // At most seven steps of renormalisation, on either side.
                    assert!((6..=240).contains(&lps) && cod_i_range - lps >= 128);
                }
            }
        }
    }

    /// The decoding engine as the flowcharts of 9.3.3.2 have it: nine bits, one by one.
    struct Flowcharts<'a> {
        data: &'a [u8],
        position: usize,
        cod_i_range: u32,
        cod_i_offset: u32,
    }

    impl<'a> Flowcharts<'a> {
        fn new(data: &'a [u8]) -> Self {
            let mut engine = Flowcharts {
                data,
                position: 0,
                cod_i_range: 510,
                cod_i_offset: 0,
            };
            (0..9).for_each(|_| engine.read_bit());
            engine
        }

        fn read_bit(&mut self) {
            let byte = self.data.get(self.position / 8).copied().unwrap_or(0);
            let bit = byte >> (7 - self.position % 8) & 1;
            self.cod_i_offset = self.cod_i_offset << 1 | u32::from(bit);
            self.position += 1;
        }

        fn renorm(&mut self) {
            while self.cod_i_range < 256 {
                self.cod_i_range <<= 1;
                self.read_bit();
            }
        }

        fn decision(&mut self, state: &mut u8, val_mps: &mut bool) -> bool {
            let lps = RANGE_TAB_LPS[usize::from(*state)][(self.cod_i_range >> 6 & 3) as usize];
            self.cod_i_range -= u32::from(lps);
            let mut bin = *val_mps;
            if self.cod_i_offset >= self.cod_i_range {
                bin = !bin;
                self.cod_i_offset -= self.cod_i_range;
                self.cod_i_range = lps.into();
                if *state == 0 {
                    *val_mps = !*val_mps;
                }
                *state = TRANS_IDX_LPS[usize::from(*state)];
            } else {
                *state = trans_idx_mps(*state);
            }
            self.renorm();
            bin
        }

        fn bypass(&mut self) -> bool {
            self.read_bit();
            let bin = self.cod_i_offset >= self.cod_i_range;
            if bin {
                self.cod_i_offset -= self.cod_i_range;
            }
            bin
        }

        fn terminate(&mut self) -> bool {
            self.cod_i_range -= 2;
            if self.cod_i_offset >= self.cod_i_range {
                return true;
            }
            self.renorm();
            false
        }
    }

    #[test]
    fn the_engine_decodes_like_the_flowcharts() {
        for seed in 0..200 {
            let mut data = noise(seed, 100);
            // Not 510 or 511.
            data[0] &= 0x7F;
            let kinds = noise(!seed, 1000);
            let mut expected = Flowcharts::new(&data);
            let mut reader = CabacReader::new(&data, 0);
            let mut contexts = [0, 13, 40, 62].map(|state| {
                let context = ContextVariable::new(state, seed % 2 == 0);
                (context, state, seed % 2 == 0)
            });
            for kind in kinds {
                match kind {
                    0..=3 => {
                        let end = expected.terminate();
                        assert_eq!(reader.decode_terminate(), end);
                        if end {
                            break;
                        }
                    }
                    4..=99 => {
                        assert_eq!(reader.engine.bypass(reader.data), expected.bypass());
                    }
                    _ => {
                        let (context, state, val_mps) = &mut contexts[usize::from(kind) % 4];
                        let bin = expected.decision(state, val_mps);
                        assert_eq!(reader.decode_decision(context), bin);
                        assert_eq!(
                            (context.p_state_idx(), context.val_mps()),
                            (*state, *val_mps)
                        );
                    }
                }
                let position = expected.position as u64;
                assert_eq!(reader.engine.bits_read(), position);
                assert_eq!(reader.check().is_err(), position > 102 * 8);
            }
        }
    }

    #[test]
    fn a_start_that_cannot_be_is_a_fault() {
        assert!(CabacReader::new(&[0xFE, 0xFF], 0).check().is_ok());
        assert!(CabacReader::new(&[0xFF, 0x00], 0).check().is_err());
        assert!(CabacReader::new(&[0xFF, 0x80], 0).check().is_err());
        // There is nothing to read at all.
        assert!(CabacReader::new(&[], 0).check().is_ok());
        assert!(CabacReader::new(&[1, 2], 3).check().is_err());
        assert!(CabacReader::new(&[1, 2], usize::MAX).check().is_err());
    }

    #[test]
    fn the_stop_bit_is_the_last_bit_read() {
        // The start reads nine bits, so the stop bit is the highest one of the second byte.
        let at_stop_bit = |data: &[u8], may_trail| CabacReader::new(data, 0).at_stop_bit(may_trail);
        assert!(at_stop_bit(&[0, 0x80], false));
        assert!(at_stop_bit(&[0, 0x80, 0, 0], false));
        assert!(at_stop_bit(&[0, 0x81], false));
        assert!(!at_stop_bit(&[0, 0x00], false));
        assert!(!at_stop_bit(&[0, 0x82], false));
        assert!(!at_stop_bit(&[0, 0xC0], false));
        assert!(!at_stop_bit(&[0, 0x80, 1], false));
        assert!(at_stop_bit(&[0, 0x80, 1], true));
        assert!(!at_stop_bit(&[0], true));
        // Seven bits later it is the lowest one.
        let last_of_byte = |byte| {
            let data = [0, byte];
            let mut reader = CabacReader::new(&data, 0);
            (0..7).for_each(|_| {
                reader.engine.bypass(reader.data);
            });
            (reader.at_stop_bit(false), reader.pcm_byte_position())
        };
        assert_eq!(last_of_byte(1), (true, 2));
        assert_eq!(last_of_byte(2), (false, 2));
    }

    /// Any data may come, and there may be none: nothing panics, and everything ends.
    #[test]
    fn noise_is_decoded_to_something() {
        let around = PatternNeighbours::default();
        for seed in 0..300 {
            let data = match seed {
                0 => vec![0xFF; 400],
                1 => Vec::new(),
                _ => noise(seed, 400),
            };
            let mut reader = CabacReader::new(&data, 0);
            let mut state = initial_contexts(seed as i32 % 52, seed % 2 == 0, seed % 3);
            for _ in 0..20 {
                assert!(reader.decode_i_mb_type(&mut state, true, false) <= 25);
                assert!(reader.decode_p_mb_type(&mut state) <= 30);
                assert!(reader.decode_b_mb_type(&mut state, true, true) <= 48);
                assert!(reader.decode_p_sub_mb_type(&mut state) <= 3);
                assert!(reader.decode_b_sub_mb_type(&mut state) <= 12);
                assert!(reader.decode_intra4x4_pred_mode(&mut state, 8) <= 8);
                assert!(reader.decode_chroma_pred_mode(&mut state, 1, 0) <= 3);
                assert!(reader.decode_cbp_luma(&mut state, &around) <= 15);
                assert!(reader.decode_cbp_chroma(&mut state, &around) <= 2);
                assert!((0..=31).contains(&reader.decode_ref_idx(&mut state, 1, 0)));
                assert!(reader.decode_mvd_comp(&mut state, 40, 33).abs() < 1 << 17);
                assert!(reader.decode_mb_qp_delta(&mut state, true).abs() <= 33);
                for (cat, max_coeff) in
                    [(0, 16), (1, 15), (2, 16), (3, 4), (3, 8), (4, 15), (5, 64)]
                {
                    let field = seed % 2 == 0;
                    let (levels, count) =
                        reader.residual_block_cabac(&mut state, cat, max_coeff, field);
                    assert_eq!(levels.len(), usize::from(count));
                    assert!(levels.windows(2).all(|pair| pair[0].0 < pair[1].0));
                    assert!(levels.iter().all(|&(at, _)| at < max_coeff));
                }
            }
        }
    }

    #[test]
    fn every_bin_string_leads_to_its_value() {
        fn value<const N: usize>(tree: &BinTree<N>, bins: &str) -> u8 {
            let last = bins.bytes().fold(0, |node, bin| {
                assert!(node & LEAF == 0, "{bins}");
                tree[usize::from(node)][usize::from(bin - b'0')]
            });
            assert!(last & LEAF != 0, "{bins}");
            last & !LEAF
        }
        // Some rows of Tables 9-36 to 9-38.
        assert_eq!(value(&I_MB_TYPE, "1001110"), 11);
        assert_eq!(value(&I_MB_TYPE, "101011"), 16);
        assert_eq!(value(&I_MB_TYPE, "11"), 25);
        assert_eq!(value(&P_MB_TYPE, "011"), 1);
        assert_eq!(value(&B_MB_TYPE, "111110"), 11);
        assert_eq!(value(&B_MB_TYPE, "1110111"), 19);
        assert_eq!(value(&B_MB_TYPE, "111111"), 22);
        assert_eq!(value(&P_SUB_MB_TYPE, "011"), 2);
        assert_eq!(value(&B_SUB_MB_TYPE, "111010"), 9);
    }
}
