//! The arithmetic decoder (9.3) and its context variables.

use crate::hevc::decode::cabac_tables as tables;
use crate::hevc::decode::cabac_tables::{InitValues, LPS_RANGE, NEXT_STATE};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::slice::SliceType;

/// Decodes bins from slice data (9.3.4.3).
///
/// Past the end of the data it goes on with zeros, so that no decoding function needs to return an
/// error for that. `check` tells.
///
/// ivlOffset isn't shifted bit by bit. `window` is ivlOffset with the next
/// `ahead` bits of the data behind it, so that ivlCurrRange is compared as
/// `range << ahead`, and reading a bit only means that `ahead` falls by 1.
/// Always ivlOffset < ivlCurrRange, as 9.3.4.3 demands of the data.
pub struct CabacReader<'a> {
    data: &'a [u8],
    /// Behind the last byte that is in `window`. It may lie behind the data.
    next: usize,
    window: u64,
    /// ivlCurrRange: 256 to 510 between two bins.
    range: u32,
    /// `MIN_AHEAD` to `MIN_AHEAD` + 31 between two bins.
    ahead: u32,
    /// A value was decoded that no valid stream has.
    fault: Option<&'static str>,
}

/// So many bits behind ivlOffset are always there: more than any bin takes with a
/// context (8), and as many as `decode_bypass_bits` takes at once.
const MIN_AHEAD: u32 = 16;

const OFFSET_TOO_LARGE: &str = "the arithmetic decoder's offset is beyond its range";

impl<'a> CabacReader<'a> {
    /// Starts at the byte `byte_offset` of `data`, the slice data without its
    /// emulation prevention bytes (9.3.2.6, initialisation of the arithmetic
    /// decoding engine).
    ///
    /// An error if less than 2 bytes are left there, "CABAC init byte offset
    /// past end of RBSP". The offset can be any number, also one near
    /// `usize::MAX`.
    pub fn new(data: &'a [u8], byte_offset: usize) -> Result<Self, DecodeError> {
        let mut reader = Self {
            data,
            next: 0,
            window: 0,
            range: 0,
            ahead: 0,
            fault: None,
        };
        if !reader.start(byte_offset) {
            return Err(DecodeError::InvalidSyntax(
                "CABAC init byte offset past end of RBSP",
            ));
        }
        Ok(reader)
    }

    /// Initialises the engine at `byte_offset` (9.3.2.6). False if there aren't
    /// two bytes.
    fn start(&mut self, byte_offset: usize) -> bool {
        let left = self.data.get(byte_offset..).map_or(0, <[u8]>::len);
        if left < 2 {
            return false;
        }
        // Four bytes are ivlOffset's 9 bits and 23 ahead.
        self.next = byte_offset;
        self.window = u64::from(self.take_four_bytes());
        self.ahead = 32 - 9;
        self.range = 510;
        self.hold_invariant();
        true
    }

    /// The data "shall not" have an offset that isn't below the range. If it has,
    /// notes that, and goes on with one that is.
    fn hold_invariant(&mut self) {
        let end = u64::from(self.range) << self.ahead;
        if self.window >= end {
            self.window = end - 1;
            self.set_fault(OFFSET_TOO_LARGE);
        }
    }

    /// The next four bytes, zeros where the data has ended.
    #[inline(always)]
    fn take_four_bytes(&mut self) -> u32 {
        let start = self.next;
        self.next += 4;
        match self.data.get(start..start + 4) {
            Some(bytes) => u32::from_be_bytes(bytes.try_into().unwrap_or_default()),
            None => self.last_bytes(start),
        }
    }

    #[cold]
    #[inline(never)]
    fn last_bytes(&self, start: usize) -> u32 {
        (start..start + 4).fold(0, |word, i| {
            word << 8 | u32::from(self.data.get(i).copied().unwrap_or(0))
        })
    }

    /// Has at least `MIN_AHEAD` bits ahead again after reading up to 16.
    #[inline(always)]
    fn refill(&mut self) {
        if self.ahead < MIN_AHEAD {
            self.window = self.window << 32 | u64::from(self.take_four_bytes());
            self.ahead += 32;
        }
    }

    /// One bin with the context variable `context`, which gets its next state
    /// (9.3.4.3.2, 9.3.4.3.3). The hottest function of the decoder.
    #[inline]
    pub fn decode_bin(&mut self, context: &mut ContextVariable) -> u32 {
        let state = usize::from(context.0);
        let q_range_idx = (self.range >> 6 & 3) as usize;
        let lps_range = u32::from(LPS_RANGE[(state & 0x7E) << 1 | q_range_idx]);
        let mps_range = self.range - lps_range;
        let mps_end = u64::from(mps_range) << self.ahead;
        // No branch: which symbol comes is what a processor can't predict.
        let is_lps = self.window >= mps_end;
        self.window -= mps_end & u64::from(is_lps).wrapping_neg();
        let range = if is_lps { lps_range } else { mps_range };
        context.0 = NEXT_STATE[(state << 1 | usize::from(is_lps)) & 0xFF];
        self.renormalize(range);
        (state as u32 & 1) ^ u32::from(is_lps)
    }

    /// RenormD (9.3.4.3.3): doubles the range until it is 256 or more, and reads
    /// a bit each time. `range` is at least 2.
    #[inline(always)]
    fn renormalize(&mut self, range: u32) {
        let bits = range.leading_zeros() - 23;
        self.range = range << bits;
        self.ahead -= bits;
        self.refill();
    }

    /// One bin without a context (9.3.4.3.4).
    #[inline]
    pub fn decode_bypass(&mut self) -> u32 {
        self.ahead -= 1;
        let end = u64::from(self.range) << self.ahead;
        let bin = self.window >= end;
        self.window -= end & u64::from(bin).wrapping_neg();
        self.refill();
        u32::from(bin)
    }

    /// The next 16 bypass bins, first bin on top, without taking them.
    ///
    /// Each step of 9.3.4.3.4 doubles the offset, adds a bit, and subtracts the
    /// range if it fits: that is long division. So the bins are the digits of the
    /// quotient of offset and bits by the range.
    #[inline(always)]
    pub fn peek_bypass_16(&self) -> u32 {
        (self.window >> (self.ahead - 16)) as u32 / self.range
    }

    /// Takes the first `n` (at most 16) of `bins`, which `peek_bypass_16` gave.
    #[inline(always)]
    pub fn take_bypass(&mut self, bins: u32, n: u32) {
        self.ahead -= n;
        self.window -= u64::from((bins >> (16 - n)) * self.range) << self.ahead;
        self.refill();
    }

    /// Alignment prior to aligned bypass decoding (9.3.4.3.6, used with
    /// cabac_bypass_alignment_enabled_flag): ivlCurrRange = 256, so the
    /// following bypass bins read the bitstream one bit at a time.
    pub fn align_bypass(&mut self) {
        self.range = 256;
        self.hold_invariant();
    }

    /// Decode `n` (at most 32) bypass bins as an unsigned integer (MSB first).
    #[inline]
    pub fn decode_bypass_bits(&mut self, n: u8) -> u32 {
        let mut value = 0u32;
        let mut left = u32::from(n);
        while left > 16 {
            let bins = self.peek_bypass_16();
            self.take_bypass(bins, 16);
            value = value << 16 | bins;
            left -= 16;
        }
        let bins = self.peek_bypass_16();
        self.take_bypass(bins, left);
        value << left | bins >> (16 - left)
    }

    /// The bin of `end_of_slice_segment_flag`, `end_of_subset_one_bit` or
    /// `pcm_flag` (9.3.4.3.5). Behind a 1 the engine only serves `last_bit`
    /// and what is built on it, `pcm_byte_position` and `reinit_at`.
    pub fn decode_terminate(&mut self) -> u32 {
        let range = self.range - 2;
        let end = u64::from(range) << self.ahead;
        if self.window >= end {
            // Nothing sound comes behind this. Should somebody read on
            // nevertheless, the offset must be below the range.
            self.window = 0;
            return 1;
        }
        self.renormalize(range);
        0
    }

    /// Notes a value that no valid stream has.
    #[cold]
    pub fn set_fault(&mut self, fault: &'static str) {
        self.fault.get_or_insert(fault);
    }

    /// An error once decoding has read clearly past the end of the
    /// data, so the slice is truncated or corrupt. Past the end the reader
    /// supplies zeros, which would otherwise go on as blocks. Likewise once a
    /// value was decoded that can't be.
    pub fn check(&self) -> Result<(), DecodeError> {
        match self.fault {
            Some(fault) => Err(DecodeError::InvalidSyntax(fault)),
            None if self.is_past_end() => Err(DecodeError::InvalidSyntax(
                "read past the end of the slice data",
            )),
            None => Ok(()),
        }
    }

    /// Whether decoding has gone clearly past the end of the data. A sound
    /// slice must never get there, although an engine may fetch bytes ahead of
    /// need. One that is cut short must get there within a few blocks.
    ///
    /// The bits ahead don't count, so this is exact: the last bit that a sound
    /// slice reads is the one behind its data, at the terminate bin.
    fn is_past_end(&self) -> bool {
        self.last_bit() >= self.data.len() * 8
    }

    /// After a terminate bin of 1, the last bit read is the one behind the
    /// data, which is set (9.3.4.3.5). Where the next byte is, if it is so.
    /// The rest of its byte should be zeros, but that isn't checked: encoders
    /// are known to set bits there, and they do no harm.
    pub fn end_of_data(&self) -> Option<usize> {
        let last = self.last_bit();
        let byte = *self.data.get(last / 8)?;
        (byte >> (7 - last % 8) & 1 == 1).then_some(last / 8 + 1)
    }

    /// Where the bit is that was read last, as the standard counts it: bit 0 is
    /// the most significant one of the first byte of `data`. Bits that the engine
    /// has fetched ahead of need don't count. It may lie behind the end of the
    /// data.
    ///
    /// After a terminate bin of 1 it is the bit that 9.3.4.3.5 calls the last one
    /// inserted in ivlOffset: rbsp_stop_one_bit or alignment_bit_equal_to_one.
    fn last_bit(&self) -> usize {
        self.next * 8 - self.ahead as usize - 1
    }

    /// Whether the data ends as the standard has it, zeros included, whatever
    /// comes behind that byte. After wrong bits that is seldom so.
    pub fn ends_cleanly(&self) -> bool {
        let last = self.last_bit();
        let byte = self.data.get(last / 8);
        byte.is_some_and(|byte| byte << (last % 8) == 0x80)
    }

    /// Whether nothing but zeros (cabac_zero_words) comes behind the data,
    /// after the terminate bin that ends a slice segment.
    pub fn is_at_end(&self) -> bool {
        self.end_of_data()
            .is_some_and(|end| self.data[end..].iter().all(|&b| b == 0))
    }

    /// The slice data, for PCM samples at `pcm_byte_position`.
    pub fn rbsp(&self) -> &[u8] {
        self.data
    }

    /// At which byte the PCM samples begin, after a `pcm_flag` of 1
    /// (7.3.8.5, 7.3.8.7, 9.3.4.3.5): the first one whose bits the engine has
    /// not read in the standard's sense. It may lie behind the end of the
    /// data; the caller checks that.
    pub fn pcm_byte_position(&self) -> usize {
        self.last_bit() / 8 + 1
    }

    /// Starts again at the byte `byte_offset`, behind PCM samples or at the
    /// next substream. The context variables stay, and so does a
    /// fault. The same error as `new` if less than 2 bytes are left there
    /// ("CABAC reinit byte offset past end of RBSP").
    pub fn reinit_at(&mut self, byte_offset: usize) -> Result<(), DecodeError> {
        if !self.start(byte_offset) {
            return Err(DecodeError::InvalidSyntax(
                "CABAC reinit byte offset past end of RBSP",
            ));
        }
        Ok(())
    }
}

/// A context variable (9.3.2.2): pStateIdx * 2 + valMps.
#[derive(Clone, Copy)]
pub struct ContextVariable(u8);

impl ContextVariable {
    /// The first state from initValue and SliceQpY, which is in 0..=51 here.
    fn new(init_value: u8, slice_qp: i32) -> Self {
        let slope_idx = i32::from(init_value >> 4);
        let offset_idx = i32::from(init_value & 15);
        let m = slope_idx * 5 - 45;
        let n = (offset_idx << 3) - 16;
        let pre_ctx_state = (((m * slice_qp) >> 4) + n).clamp(1, 126) as u8;
        Self(if pre_ctx_state <= 63 {
            (63 - pre_ctx_state) << 1
        } else {
            (pre_ctx_state - 64) << 1 | 1
        })
    }
}

/// initType (9.3.2.2) of a slice. `cabac_init_flag` is not present in I slices
/// and has no effect there.
pub fn init_type(slice_type: SliceType, cabac_init_flag: bool) -> usize {
    match (slice_type, cabac_init_flag) {
        (SliceType::I, _) => 0,
        (SliceType::P, false) | (SliceType::B, true) => 1,
        (SliceType::P, true) | (SliceType::B, false) => 2,
    }
}

/// Declares `CabacContexts`: for each syntax element its context variables, in the
/// order of ctxInc, and the table of their first values.
macro_rules! cabac_contexts {
    ($($element:ident: $count:literal = $table:ident,)*) => {
        /// All that is synchronised where a slice segment, tile or CTB row
        /// starts: the context variables of all syntax elements, and StatCoeff
        /// (9.3.2.2 and 9.3.3.11, for persistent_rice_adaptation_enabled_flag).
        /// `decoder.rs` copies it as a whole for dependent slice segments and
        /// wavefronts.
        #[derive(Clone, Copy)]
        pub struct CabacContexts {
            $(pub $element: [ContextVariable; $count],)*
            pub stat_coeff: [u8; 4],
        }

        impl CabacContexts {
            /// Every variable's first state from its initValue and SliceQpY,
            /// which is clipped to 0..=51 for that (9.3.2.2). StatCoeff is 0.
            #[inline(never)]
            pub fn init(slice_qp: i32, slice_type: SliceType, cabac_init_flag: bool) -> Self {
                let init_type = init_type(slice_type, cabac_init_flag);
                let slice_qp = slice_qp.clamp(0, 51);
                Self {
                    $($element: first_states(&tables::$table, init_type, slice_qp),)*
                    stat_coeff: [0; 4],
                }
            }
        }
    };
}

fn first_states<const N: usize>(
    values: &InitValues<N>,
    init_type: usize,
    slice_qp: i32,
) -> [ContextVariable; N] {
    values[init_type].map(|value| ContextVariable::new(value, slice_qp))
}

cabac_contexts! {
    sao_merge_flag: 1 = SAO_MERGE_FLAG,
    sao_type_idx: 1 = SAO_TYPE_IDX,
    split_cu_flag: 3 = SPLIT_CU_FLAG,
    cu_transquant_bypass_flag: 1 = CU_TRANSQUANT_BYPASS_FLAG,
    cu_skip_flag: 3 = CU_SKIP_FLAG,
    pred_mode_flag: 1 = PRED_MODE_FLAG,
    part_mode: 4 = PART_MODE,
    prev_intra_luma_pred_flag: 1 = PREV_INTRA_LUMA_PRED_FLAG,
    intra_chroma_pred_mode: 1 = INTRA_CHROMA_PRED_MODE,
    rqt_root_cbf: 1 = RQT_ROOT_CBF,
    merge_flag: 1 = MERGE_FLAG,
    merge_idx: 1 = MERGE_IDX,
    inter_pred_idc: 5 = INTER_PRED_IDC,
    ref_idx: 2 = REF_IDX,
    mvp_flag: 1 = MVP_FLAG,
    split_transform_flag: 3 = SPLIT_TRANSFORM_FLAG,
    cbf_luma: 2 = CBF_LUMA,
    cbf_chroma: 5 = CBF_CHROMA,
    abs_mvd_greater0_flag: 1 = ABS_MVD_GREATER0_FLAG,
    abs_mvd_greater1_flag: 1 = ABS_MVD_GREATER1_FLAG,
    cu_qp_delta_abs: 2 = CU_QP_DELTA_ABS,
    transform_skip_flag: 2 = TRANSFORM_SKIP_FLAG,
    last_sig_coeff_x_prefix: 18 = LAST_SIG_COEFF_X_PREFIX,
    last_sig_coeff_y_prefix: 18 = LAST_SIG_COEFF_Y_PREFIX,
    coded_sub_block_flag: 4 = CODED_SUB_BLOCK_FLAG,
    sig_coeff_flag: 44 = SIG_COEFF_FLAG,
    coeff_abs_level_greater1_flag: 24 = COEFF_ABS_LEVEL_GREATER1_FLAG,
    coeff_abs_level_greater2_flag: 6 = COEFF_ABS_LEVEL_GREATER2_FLAG,
    explicit_rdpcm_flag: 2 = EXPLICIT_RDPCM_FLAG,
    explicit_rdpcm_dir_flag: 2 = EXPLICIT_RDPCM_DIR_FLAG,
    cu_chroma_qp_offset_flag: 1 = CU_CHROMA_QP_OFFSET_FLAG,
    cu_chroma_qp_offset_idx: 1 = CU_CHROMA_QP_OFFSET_IDX,
    log2_res_scale_abs_plus1: 8 = LOG2_RES_SCALE_ABS_PLUS1,
    res_scale_sign_flag: 2 = RES_SCALE_SIGN_FLAG,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// With the range at its first value, bypass bins are the bits of the
    /// data, as long as these don't come near the range.
    #[test]
    fn test_decode_bypass_round_trip() {
        let data = [0xB4, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        let mut cabac = CabacReader::new(&data, 0).unwrap();
        // 0xB4 = 0b1011_0100.
        let expected = [1, 0, 1, 1, 0, 1, 0, 0];
        for &b in &expected {
            assert_eq!(cabac.decode_bypass(), b, "bypass bin mismatch");
        }
    }

    /// Decoding `n` bypass bits should equal the multi-bit helper.
    #[test]
    fn test_decode_bypass_bits_matches_loop() {
        let data = [0xCA, 0xFE, 0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC];
        let mut a = CabacReader::new(&data, 0).unwrap();
        let mut b = CabacReader::new(&data, 0).unwrap();
        let n = 12;
        let v1 = a.decode_bypass_bits(n);
        let mut v2 = 0u32;
        for _ in 0..n {
            v2 = (v2 << 1) | b.decode_bypass();
        }
        assert_eq!(v1, v2);
        assert_eq!(v1 >> n, 0); // top bits zero
    }

    /// initType as 9.3.2.2 has it.
    #[test]
    fn test_init_type_for_slice() {
        // I-slice ignores cabac_init_flag and always picks 0.
        assert_eq!(init_type(SliceType::I, false), 0);
        assert_eq!(init_type(SliceType::I, true), 0);
        // P-slice: 1 by default, 2 with cabac_init_flag.
        assert_eq!(init_type(SliceType::P, false), 1);
        assert_eq!(init_type(SliceType::P, true), 2);
        // B-slice: 2 by default, 1 with cabac_init_flag.
        assert_eq!(init_type(SliceType::B, false), 2);
        assert_eq!(init_type(SliceType::B, true), 1);
    }

    /// `reinit_at` should reset the arithmetic engine to a fresh state,
    /// equivalent to constructing a new `CabacReader` at the same offset.
    #[test]
    fn test_reinit_at_matches_fresh_new() {
        let data = [0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x23, 0x45, 0x67];
        let mut a = CabacReader::new(&data, 0).unwrap();
        // Consume a few bypass bins to advance state.
        let _ = a.decode_bypass_bits(4);
        a.reinit_at(4).unwrap();
        let mut b = CabacReader::new(&data, 4).unwrap();
        assert_eq!(a.decode_bypass_bits(16), b.decode_bypass_bits(16));
        assert!(a.reinit_at(7).is_err());
    }

    /// The engine of 9.3.4.3 as the standard has it, bit by bit.
    struct Plain<'a> {
        data: &'a [u8],
        bits_read: usize,
        range: u32,
        offset: u32,
    }

    impl<'a> Plain<'a> {
        fn new(data: &'a [u8]) -> Self {
            let mut plain = Self {
                data,
                bits_read: 0,
                range: 510,
                offset: 0,
            };
            for _ in 0..9 {
                plain.read_bit();
            }
            plain
        }

        fn read_bit(&mut self) {
            let byte = self.data.get(self.bits_read / 8).copied().unwrap_or(0);
            let bit = byte >> (7 - self.bits_read % 8) & 1;
            self.offset = self.offset << 1 | u32::from(bit);
            self.bits_read += 1;
        }

        fn renormalize(&mut self) {
            while self.range < 256 {
                self.range <<= 1;
                self.read_bit();
            }
        }

        fn decision(&mut self, p_state_idx: &mut u8, val_mps: &mut u32) -> u32 {
            let q = self.range as usize >> 6 & 3;
            let lps_range = u32::from(LPS_RANGE[usize::from(*p_state_idx) * 4 + q]);
            self.range -= lps_range;
            let bin = if self.offset >= self.range {
                self.offset -= self.range;
                self.range = lps_range;
                1 - *val_mps
            } else {
                *val_mps
            };
            let lps = usize::from(bin != *val_mps);
            let next = NEXT_STATE[(usize::from(*p_state_idx) * 2 + *val_mps as usize) * 2 + lps];
            (*p_state_idx, *val_mps) = (next / 2, u32::from(next % 2));
            self.renormalize();
            bin
        }

        fn bypass(&mut self) -> u32 {
            self.read_bit();
            let bin = self.offset >= self.range;
            if bin {
                self.offset -= self.range;
            }
            u32::from(bin)
        }

        fn terminate(&mut self) -> u32 {
            self.range -= 2;
            if self.offset >= self.range {
                return 1;
            }
            self.renormalize();
            0
        }
    }

    /// Any mixture of bins, of any data, up to and past its end.
    #[test]
    fn matches_the_engine_of_the_standard() {
        let mut seed = 0x9E37_79B9_7F4A_7C15u64;
        let mut random = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 32) as u32
        };
        for _ in 0..300 {
            let len = 2 + random() as usize % 60;
            let mut data: Vec<u8> = (0..len).map(|_| random() as u8).collect();
            data[0] &= 0x7F;
            let mut reader = CabacReader::new(&data, 0).unwrap();
            let mut plain = Plain::new(&data);
            let mut context = ContextVariable::new(154, 30);
            let (mut p_state_idx, mut val_mps) = (context.0 / 2, u32::from(context.0 % 2));
            for _ in 0..500 {
                match random() % 8 {
                    0 => assert_eq!(reader.decode_bypass(), plain.bypass()),
                    1 => {
                        let n = random() % 33;
                        let bits = (0..n).fold(0u64, |v, _| v << 1 | u64::from(plain.bypass()));
                        assert_eq!(u64::from(reader.decode_bypass_bits(n as u8)), bits);
                    }
                    2 if random() % 8 == 0 => {
                        let bin = plain.terminate();
                        assert_eq!(reader.decode_terminate(), bin);
                        if bin == 1 {
                            break;
                        }
                    }
                    _ => assert_eq!(
                        reader.decode_bin(&mut context),
                        plain.decision(&mut p_state_idx, &mut val_mps)
                    ),
                }
                assert_eq!(reader.last_bit() + 1, plain.bits_read);
                assert_eq!(reader.is_past_end(), plain.bits_read > data.len() * 8);
            }
            assert_eq!(reader.last_bit() + 1, plain.bits_read);
        }
    }

    /// The end of the data, by hand: at once a terminate bin of 1 has an offset
    /// of 508 or 509. Its last bit is the one behind the data, here the ninth.
    #[test]
    fn a_terminate_bin_finds_the_end_of_the_data() {
        // 509 = 0b1_1111_1101.
        let data = [0xFE, 0x80, 0x12, 0x34];
        let mut cabac = CabacReader::new(&data, 0).unwrap();
        assert_eq!(cabac.decode_terminate(), 1);
        assert_eq!(cabac.last_bit(), 8);
        assert_eq!(cabac.end_of_data(), Some(2));
        assert_eq!(cabac.pcm_byte_position(), 2);
        assert!(cabac.ends_cleanly());
        assert!(!cabac.is_at_end());
        assert!(cabac.check().is_ok());
        // 508: the bit behind the data isn't set.
        let data = [0xFE, 0x00];
        let mut cabac = CabacReader::new(&data, 0).unwrap();
        assert_eq!(cabac.decode_terminate(), 1);
        assert_eq!(cabac.end_of_data(), None);
    }

    /// An offset that isn't below the range is damage, and must not wrap later.
    #[test]
    fn an_offset_beyond_the_range_is_a_fault() {
        let mut cabac = CabacReader::new(&[0xFF; 8], 0).unwrap();
        assert!(cabac.check().is_err());
        let mut context = ContextVariable::new(154, 26);
        for _ in 0..100 {
            cabac.decode_bin(&mut context);
            cabac.decode_bypass_bits(32);
            cabac.align_bypass();
            cabac.decode_bypass_bits(7);
            cabac.decode_terminate();
        }
    }

    #[test]
    fn too_little_data_is_an_error() {
        for offset in [1, 2, 3, usize::MAX - 1, usize::MAX] {
            assert!(CabacReader::new(&[0, 0], offset).is_err(), "{offset}");
        }
        assert!(CabacReader::new(&[0, 0], 0).is_ok());
    }

    /// Reading on behind the end gives an error soon, whatever the bins.
    #[test]
    fn reading_past_the_end_is_noticed() {
        let mut cabac = CabacReader::new(&[0x12, 0x34, 0x56], 0).unwrap();
        assert!(cabac.check().is_ok());
        cabac.decode_bypass_bits(15);
        assert!(cabac.check().is_ok());
        cabac.decode_bypass();
        assert!(cabac.check().is_err());
    }

    /// 9.3.2.2 by hand for initValue 154: slopeIdx 9, offsetIdx 10, so m = 0 and
    /// n = 64: pStateIdx 0, valMps 1 at any QP. For 110: slopeIdx 6, offsetIdx 14,
    /// m = -15, n = 96; at QP 26: ( -390 >> 4 ) + 96 = 71.
    #[test]
    fn first_states_of_context_variables() {
        assert_eq!(ContextVariable::new(154, 0).0, 1);
        assert_eq!(ContextVariable::new(154, 51).0, 1);
        assert_eq!(ContextVariable::new(110, 26).0, 7 * 2 + 1);
        // 63 at QP 51: slopeIdx 3, offsetIdx 15: ( -30 * 51 >> 4 ) + 104 = 8.
        assert_eq!(ContextVariable::new(63, 51).0, (63 - 8) * 2);
        let contexts = CabacContexts::init(-7, SliceType::B, false);
        assert_eq!(contexts.merge_flag[0].0, ContextVariable::new(154, 0).0);
        assert_eq!(
            contexts.split_transform_flag[0].0,
            ContextVariable::new(224, 0).0
        );
    }
}
