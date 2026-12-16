//! Scaling lists: `scaling_list_data( )` (7.3.4) and the ScalingFactor arrays (7.4.5).

use crate::hevc::decode::bitstream::BitstreamReader;
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::residual_coding::{scan_position, ScanOrder};

/// Table 7-6, ScalingList[ 1..3 ][ 0..2 ]: the default for intra blocks.
#[rustfmt::skip]
const DEFAULT_INTRA: [u8; 64] = [
     16,  16,  16,  16,  16,  16,  16,  16,  16,  16,  17,  16,  17,  16,  17,  18,
     17,  18,  18,  17,  18,  21,  19,  20,  21,  20,  19,  21,  24,  22,  22,  24,
     24,  22,  22,  24,  25,  25,  27,  30,  27,  25,  25,  29,  31,  35,  35,  31,
     29,  36,  41,  44,  41,  36,  47,  54,  54,  47,  65,  70,  65,  88,  88, 115,
];

/// Table 7-6, ScalingList[ 1..3 ][ 3..5 ]: the default for inter blocks.
#[rustfmt::skip]
const DEFAULT_INTER: [u8; 64] = [
     16,  16,  16,  16,  16,  16,  16,  16,  16,  16,  17,  17,  17,  17,  17,  18,
     18,  18,  18,  18,  18,  20,  20,  20,  20,  20,  20,  20,  24,  24,  24,  24,
     24,  24,  24,  24,  25,  25,  25,  25,  25,  25,  25,  28,  28,  28,  28,  28,
     28,  33,  33,  33,  33,  33,  41,  41,  41,  41,  54,  54,  54,  71,  71,  91,
];

/// ScalingList[ sizeId ][ matrixId ] in the order it is coded, and what
/// `scaling_list_dc_coef_minus8` + 8 is for it. 4x4 blocks use the first 16, and
/// no extra DC value, nor do 8x8 blocks.
#[derive(Clone, Copy)]
struct List {
    coefs: [u8; 64],
    dc: u8,
}

impl List {
    /// Tables 7-5 and 7-6. The DC value is 16 then (7.4.5).
    fn default(size_id: usize, matrix_id: usize) -> Self {
        let coefs = match (size_id, matrix_id) {
            (0, _) => [16; 64],
            (_, 0..=2) => DEFAULT_INTRA,
            _ => DEFAULT_INTER,
        };
        Self { coefs, dc: 16 }
    }
}

/// The scaling factors of an SPS or a PPS, for every sizeId and matrixId
/// (7.4.5). `residual_coding.rs` reads them for each coefficient, so they should
/// be stored in the way that suits it.
///
/// In 4:4:4 there are chroma blocks of 32x32, whose factors 7.4.5 derives from
/// the lists for 16x16 (ChromaArrayType equal to 3).
#[derive(Debug, Clone)]
pub struct ScalingList {
    /// ScalingFactor[ sizeId ][ matrixId ] one after the other, each in raster
    /// order: 6 of 4x4, 6 of 8x8, 6 of 16x16 and 6 of 32x32.
    factors: Vec<u8>,
    /// What 7.4.5 forbids, if there is any of it: a coefficient of 0, or a
    /// difference to the one before outside of -128..=127. The pictures that use
    /// these lists are damaged.
    pub flaw: Option<&'static str>,
}

impl ScalingList {
    /// The default lists (7.4.5, tables for ScalingList), which hold when
    /// `scaling_list_enabled_flag` is set and no lists are present.
    pub fn default_lists() -> Self {
        Self::from_lists(&std::array::from_fn(|size_id| {
            std::array::from_fn(|matrix_id| List::default(size_id, matrix_id))
        }))
    }

    /// The factors for blocks of `4 << size_id` samples a side, in raster order.
    /// matrixId is in table 7-4: cIdx, and 3 more for blocks that aren't intra.
    pub fn factors(&self, size_id: usize, matrix_id: usize) -> &[u8] {
        let len = 16 << (2 * size_id);
        // The sizes before take 6 * ( 16 + 64 + ... ).
        let start = 6 * (len - 16) / 3 + matrix_id * len;
        &self.factors[start..start + len]
    }

    /// Equations 7-44 to 7-51.
    fn from_lists(lists: &[[List; 6]; 4]) -> Self {
        let mut factors = Vec::with_capacity(6 * (16 + 64 + 256 + 1024));
        for (size_id, of_size) in lists.iter().enumerate() {
            for (matrix_id, own) in of_size.iter().enumerate() {
                // Only luma has lists of its own for 32x32. Chroma blocks of that
                // size take those for 16x16, stretched.
                let list = match (size_id, matrix_id) {
                    (3, 1 | 2 | 4 | 5) => &lists[2][matrix_id],
                    _ => own,
                };
                // Lists of 8x8 are stretched to the size of the larger blocks.
                let log2_list = if size_id == 0 { 2 } else { 3 };
                let shift = size_id + 2 - log2_list;
                let mut raster = [0; 64];
                for (i, &coef) in list.coefs[..1 << (2 * log2_list)].iter().enumerate() {
                    let (x, y) = scan_position(log2_list, ScanOrder::Diag, i);
                    raster[(y << log2_list) + x] = coef;
                }
                let start = factors.len();
                let size = 4 << size_id;
                for y in 0..size {
                    let row = &raster[(y >> shift) << log2_list..];
                    factors.extend((0..size).map(|x| row[x >> shift]));
                }
                if size_id > 1 {
                    factors[start] = list.dc;
                }
            }
        }
        Self {
            factors,
            flaw: None,
        }
    }
}

/// `scaling_list_data( )` (7.3.4, 7.4.5). A list is coded, copied from an
/// earlier one of the same size (`scaling_list_pred_matrix_id_delta`, which
/// counts in steps of 3 for 32x32), or the default.
///
/// Damage to report, each as `DecodeError::InvalidSyntax`:
/// - a delta that points before the first list: "invalid delta in scaling list
///   data"
/// - `scaling_list_dc_coef_minus8` outside -7..=247: "scaling_list_dc_coef_minus8
///   out of range"
///
/// `scaling_list_delta_coef` must be in -128..=127, and no coefficient may be 0. The
/// rest of the parameter set can be read all the same, so that this isn't an error but
/// the `flaw` of the result.
pub fn parse_scaling_list_data(r: &mut BitstreamReader) -> Result<ScalingList, DecodeError> {
    let mut lists: [[List; 6]; 4] = [[List::default(0, 0); 6]; 4];
    let mut flaw = None;
    for (size_id, lists) in lists.iter_mut().enumerate() {
        let step = if size_id == 3 { 3 } else { 1 };
        for matrix_id in (0..6).step_by(step) {
            let pred_mode_flag = r.read_bit()? == 1;
            if !pred_mode_flag {
                // scaling_list_pred_matrix_id_delta
                let delta = r.read_ue()? as usize;
                lists[matrix_id] = if delta == 0 {
                    List::default(size_id, matrix_id)
                } else {
                    let reference = delta
                        .checked_mul(step)
                        .and_then(|back| matrix_id.checked_sub(back));
                    lists[reference.ok_or(DecodeError::InvalidSyntax(
                        "invalid delta in scaling list data",
                    ))?]
                };
                continue;
            }
            let list = &mut lists[matrix_id];
            let mut next_coef = 8;
            if size_id > 1 {
                let dc_coef_minus8 = r.read_se()?;
                if !(-7..=247).contains(&dc_coef_minus8) {
                    return Err(DecodeError::InvalidSyntax(
                        "scaling_list_dc_coef_minus8 out of range",
                    ));
                }
                next_coef = dc_coef_minus8 + 8;
                list.dc = next_coef as u8;
            }
            let coef_num = if size_id == 0 { 16 } else { 64 };
            for coef in &mut list.coefs[..coef_num] {
                let delta = r.read_se()?;
                if !(-128..=127).contains(&delta) {
                    flaw = Some("scaling_list_delta_coef is out of range");
                }
                // The standard adds 256 and takes the remainder, for deltas from
                // -128. This is the same, and stands any delta.
                next_coef = next_coef.wrapping_add(delta) & 0xFF;
                if next_coef == 0 {
                    flaw = flaw.or(Some("a coefficient of a scaling list is 0"));
                }
                *coef = next_coef as u8;
            }
        }
    }
    Ok(ScalingList {
        flaw,
        ..ScalingList::from_lists(&lists)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes bits for `parse_scaling_list_data`.
    #[derive(Default)]
    struct Bits(Vec<bool>);

    impl Bits {
        fn bit(&mut self, bit: bool) -> &mut Self {
            self.0.push(bit);
            self
        }

        fn ue(&mut self, value: u32) -> &mut Self {
            let code = u64::from(value) + 1;
            let len = 64 - code.leading_zeros();
            self.0.extend((1..len).map(|_| false));
            self.0.extend((0..len).rev().map(|i| code >> i & 1 == 1));
            self
        }

        fn se(&mut self, value: i32) -> &mut Self {
            self.ue(if value > 0 {
                value as u32 * 2 - 1
            } else {
                value.unsigned_abs() * 2
            })
        }

        fn parse(&self) -> Result<ScalingList, DecodeError> {
            let mut bytes = vec![0u8; self.0.len() / 8 + 1];
            for (i, &bit) in self.0.iter().enumerate() {
                bytes[i / 8] |= u8::from(bit) << (7 - i % 8);
            }
            parse_scaling_list_data(&mut BitstreamReader::new(&bytes))
        }
    }

    /// Flat for 4x4. For 8x8 the corners, and the ends of the second diagonal,
    /// which goes up to the right: table 7-6 has 16 and 16 there, and 115 at last.
    #[test]
    fn default_factors() {
        let lists = ScalingList::default_lists();
        for matrix_id in 0..6 {
            assert!(lists.factors(0, matrix_id).iter().all(|&m| m == 16));
        }
        let intra = lists.factors(1, 0);
        assert_eq!((intra[0], intra[63]), (16, 115));
        // i = 28 is x = 0, y = 7, and i = 35 is x = 7, y = 0: a diagonal of 8.
        assert_eq!(
            (intra[7 * 8], intra[7]),
            (DEFAULT_INTRA[28], DEFAULT_INTRA[35])
        );
        assert_eq!(lists.factors(1, 5)[63], 91);
        for size_id in 2..4 {
            for matrix_id in 0..6 {
                let (n, large) = (4 << size_id, lists.factors(size_id, matrix_id));
                let small = lists.factors(1, matrix_id);
                for y in 0..n {
                    for x in 0..n {
                        let m = small[y * 8 / n * 8 + x * 8 / n];
                        assert_eq!(large[y * n + x], m);
                    }
                }
            }
        }
    }

    /// No list coded but with a delta of 0: the default.
    #[test]
    fn all_by_default() {
        let mut bits = Bits::default();
        for _ in 0..20 {
            bits.bit(false).ue(0);
        }
        let parsed = bits.parse().unwrap();
        assert_eq!(parsed.factors, ScalingList::default_lists().factors);
    }

    /// Coded lists, copies of them with their DC value, and the chroma factors for
    /// 32x32, which come from the lists for 16x16.
    #[test]
    fn coded_and_copied_lists() {
        let mut bits = Bits::default();
        // 4x4: 9, 10, ... 24, then five copies of the one before.
        bits.bit(true);
        for _ in 0..16 {
            bits.se(1);
        }
        for _ in 0..5 {
            bits.bit(false).ue(1);
        }
        // 8x8: the first wraps round from 8 to 255, then back to 1.
        bits.bit(true).se(-9).se(2);
        for _ in 0..62 {
            bits.se(0);
        }
        for _ in 0..5 {
            bits.bit(false).ue(0);
        }
        // 16x16: number 1 is flat 50 with a DC of 40, number 2 a copy.
        bits.bit(false).ue(0).bit(true).se(32).se(10);
        for _ in 0..63 {
            bits.se(0);
        }
        bits.bit(false).ue(1);
        for _ in 0..3 {
            bits.bit(false).ue(0);
        }
        // 32x32: number 0 is flat 99, the other (3) refers to it by 1 step.
        bits.bit(true).se(91);
        for _ in 0..64 {
            bits.se(0);
        }
        bits.bit(false).ue(1);
        let lists = bits.parse().unwrap();
        for matrix_id in 0..6 {
            let m = lists.factors(0, matrix_id);
            // The up-right diagonal scan of 6.5.3: (0,0), (0,1), (1,0), (0,2) ...
            assert_eq!((m[0], m[4], m[1], m[8], m[15]), (9, 10, 11, 12, 24));
        }
        let m = lists.factors(1, 0);
        assert_eq!((m[0], m[8], m[63]), (255, 1, 1));
        for size_id in 2..4 {
            for matrix_id in 1..3 {
                let m = lists.factors(size_id, matrix_id);
                assert_eq!(m[0], 40);
                assert!(m[1..].iter().all(|&m| m == 50), "{size_id}, {matrix_id}");
            }
        }
        for matrix_id in [0, 3] {
            assert!(lists.factors(3, matrix_id).iter().all(|&m| m == 99));
        }
    }

    /// 7.4.5: no coefficient is 0, and the differences are in -128..=127. The lists can be read, with a
    /// flaw. A DC value can't be 0.
    #[test]
    fn forbidden_coefficients() {
        let zero = Some("a coefficient of a scaling list is 0");
        let far = Some("scaling_list_delta_coef is out of range");
        for (first, second, flaw) in [
            (-7, 0, None),
            (-8, 1, zero),
            (8, -16, zero),
            (120, 127, None),
            (120, 128, far),
            (-128, 0, None),
            (-129, 0, far),
            (i32::MAX, i32::MIN + 2, far),
        ] {
            let mut bits = Bits::default();
            bits.bit(true).se(first).se(second);
            (2..16).for_each(|_| _ = bits.se(0));
            (1..20).for_each(|_| _ = bits.bit(false).ue(0));
            assert_eq!(bits.parse().unwrap().flaw, flaw, "{first}, {second}");
        }
        assert_eq!(ScalingList::default_lists().flaw, None);
    }

    #[test]
    fn damaged_lists() {
        let delta = DecodeError::InvalidSyntax("invalid delta in scaling list data");
        let dc = DecodeError::InvalidSyntax("scaling_list_dc_coef_minus8 out of range");
        let skip = |bits: &mut Bits, lists| {
            for _ in 0..lists {
                bits.bit(false).ue(0);
            }
        };
        for (lists, value) in [
            (0, 1),
            (2, 3),
            (19, 2),
            (19, u32::MAX - 1),
            (3, u32::MAX - 1),
        ] {
            let mut bits = Bits::default();
            skip(&mut bits, lists);
            bits.bit(false).ue(value);
            assert_eq!(bits.parse().err(), Some(delta.clone()), "{lists}, {value}");
        }
        for value in [-8, 248, i32::MAX, i32::MIN + 2] {
            let mut bits = Bits::default();
            skip(&mut bits, 12);
            bits.bit(true).se(value);
            assert_eq!(bits.parse().err(), Some(dc.clone()), "{value}");
        }
        // Any delta of a coefficient is survived.
        let mut bits = Bits::default();
        bits.bit(true);
        for i in 0..16 {
            bits.se([i32::MAX, i32::MIN + 2][i % 2]);
        }
        skip(&mut bits, 19);
        assert!(bits.parse().is_ok());
    }
}
