//! The variable-length codes of ISO/IEC 13818-2 Annex B, without those of the scalable profiles
//! and of chroma formats other than 4:2:0. The tables are written as the standard prints them and turned into lookup tables at compile time.

use super::headers::PictureType;
use crate::bits::{BitReader, BitWriter};

/// The outcome of reading slice data; the error says what is wrong with it.
pub(crate) type Syntax<T> = Result<T, &'static str>;

/// What the bits at the reader stand for. `len` 0 means that no code starts with them.
#[derive(Clone, Copy)]
struct Entry {
    value: u16,
    len: u8,
}

type Code = (&'static str, u16);

/// Adds `codes` to a table indexed by the bits that follow `skipped` leading zeros.
/// Codes that are too long for it, or that fit a table without `skipped`, are left out.
const fn add<const SIZE: usize>(
    mut table: [Entry; SIZE],
    codes: &[Code],
    skipped: u32,
) -> [Entry; SIZE] {
    let width = skipped + SIZE.trailing_zeros();
    let mut i = 0;
    while i < codes.len() {
        let (bits, len) = parse(codes[i].0);
        let here = if skipped == 0 {
            len <= width
        } else {
            len > FAST_BITS
        };
        if here {
            let first = (bits << (width - len)) as usize;
            let mut n = 0;
            while n < 1 << (width - len) {
                table[first + n] = Entry {
                    value: codes[i].1,
                    len: len as u8,
                };
                n += 1;
            }
        }
        i += 1;
    }
    table
}

const fn table<const SIZE: usize>(codes: &[Code]) -> [Entry; SIZE] {
    add([Entry { value: 0, len: 0 }; SIZE], codes, 0)
}

/// The value and length of a code written as in the standard, with spaces between groups.
const fn parse(code: &str) -> (u32, u32) {
    let text = code.as_bytes();
    let (mut bits, mut len, mut i) = (0, 0, 0);
    while i < text.len() {
        if text[i] != b' ' {
            bits = bits << 1 | (text[i] - b'0') as u32;
            len += 1;
        }
        i += 1;
    }
    (bits, len)
}

fn lookup<const SIZE: usize>(r: &mut BitReader, table: &[Entry; SIZE]) -> Option<u16> {
    let entry = table[r.peek(SIZE.trailing_zeros()) as usize];
    if entry.len == 0 {
        return None;
    }
    r.skip(entry.len.into())?;
    Some(entry.value)
}

const MACROBLOCK_ESCAPE: u16 = 0;

/// Table B.1.
const ADDRESS_INCREMENT: [Code; 34] = [
    ("1", 1),
    ("011", 2),
    ("010", 3),
    ("0011", 4),
    ("0010", 5),
    ("0001 1", 6),
    ("0001 0", 7),
    ("0000 111", 8),
    ("0000 110", 9),
    ("0000 1011", 10),
    ("0000 1010", 11),
    ("0000 1001", 12),
    ("0000 1000", 13),
    ("0000 0111", 14),
    ("0000 0110", 15),
    ("0000 0101 11", 16),
    ("0000 0101 10", 17),
    ("0000 0101 01", 18),
    ("0000 0101 00", 19),
    ("0000 0100 11", 20),
    ("0000 0100 10", 21),
    ("0000 0100 011", 22),
    ("0000 0100 010", 23),
    ("0000 0100 001", 24),
    ("0000 0100 000", 25),
    ("0000 0011 111", 26),
    ("0000 0011 110", 27),
    ("0000 0011 101", 28),
    ("0000 0011 100", 29),
    ("0000 0011 011", 30),
    ("0000 0011 010", 31),
    ("0000 0011 001", 32),
    ("0000 0011 000", 33),
    ("0000 0001 000", MACROBLOCK_ESCAPE),
];

/// The properties a macroblock type stands for, as flags.
pub(crate) mod macroblock {
    pub(crate) const QUANT: u16 = 1;
    pub(crate) const FORWARD: u16 = 2;
    pub(crate) const BACKWARD: u16 = 4;
    pub(crate) const PATTERN: u16 = 8;
    pub(crate) const INTRA: u16 = 16;
}
use macroblock::{BACKWARD, FORWARD, INTRA, PATTERN, QUANT};

/// Table B.2.
const MACROBLOCK_TYPE_I: [Code; 2] = [("1", INTRA), ("01", QUANT | INTRA)];

/// Table B.3.
const MACROBLOCK_TYPE_P: [Code; 7] = [
    ("1", FORWARD | PATTERN),
    ("01", PATTERN),
    ("001", FORWARD),
    ("0001 1", INTRA),
    ("0001 0", QUANT | FORWARD | PATTERN),
    ("0000 1", QUANT | PATTERN),
    ("0000 01", QUANT | INTRA),
];

/// Table B.4.
const MACROBLOCK_TYPE_B: [Code; 11] = [
    ("10", FORWARD | BACKWARD),
    ("11", FORWARD | BACKWARD | PATTERN),
    ("010", BACKWARD),
    ("011", BACKWARD | PATTERN),
    ("0010", FORWARD),
    ("0011", FORWARD | PATTERN),
    ("0001 1", INTRA),
    ("0001 0", QUANT | FORWARD | BACKWARD | PATTERN),
    ("0000 11", QUANT | FORWARD | PATTERN),
    ("0000 10", QUANT | BACKWARD | PATTERN),
    ("0000 01", QUANT | INTRA),
];

/// Table B.9 without the code for 0, which 4:2:0 may not use.
const CODED_BLOCK_PATTERN: [Code; 63] = [
    ("111", 60),
    ("1101", 4),
    ("1100", 8),
    ("1011", 16),
    ("1010", 32),
    ("1001 1", 12),
    ("1001 0", 48),
    ("1000 1", 20),
    ("1000 0", 40),
    ("0111 1", 28),
    ("0111 0", 44),
    ("0110 1", 52),
    ("0110 0", 56),
    ("0101 1", 1),
    ("0101 0", 61),
    ("0100 1", 2),
    ("0100 0", 62),
    ("0011 11", 24),
    ("0011 10", 36),
    ("0011 01", 3),
    ("0011 00", 63),
    ("0010 111", 5),
    ("0010 110", 9),
    ("0010 101", 17),
    ("0010 100", 33),
    ("0010 011", 6),
    ("0010 010", 10),
    ("0010 001", 18),
    ("0010 000", 34),
    ("0001 1111", 7),
    ("0001 1110", 11),
    ("0001 1101", 19),
    ("0001 1100", 35),
    ("0001 1011", 13),
    ("0001 1010", 49),
    ("0001 1001", 21),
    ("0001 1000", 41),
    ("0001 0111", 14),
    ("0001 0110", 50),
    ("0001 0101", 22),
    ("0001 0100", 42),
    ("0001 0011", 15),
    ("0001 0010", 51),
    ("0001 0001", 23),
    ("0001 0000", 43),
    ("0000 1111", 25),
    ("0000 1110", 37),
    ("0000 1101", 26),
    ("0000 1100", 38),
    ("0000 1011", 29),
    ("0000 1010", 45),
    ("0000 1001", 53),
    ("0000 1000", 57),
    ("0000 0111", 30),
    ("0000 0110", 46),
    ("0000 0101", 54),
    ("0000 0100", 58),
    ("0000 0011 1", 31),
    ("0000 0011 0", 47),
    ("0000 0010 1", 55),
    ("0000 0010 0", 59),
    ("0000 0001 1", 27),
    ("0000 0001 0", 39),
];

/// Table B.11, as the value plus one.
const DMVECTOR: [Code; 3] = [("11", 0), ("0", 1), ("10", 2)];

/// Table B.10, magnitudes only: a sign bit follows every code but 0's.
const MOTION_CODE: [Code; 17] = [
    ("1", 0),
    ("01", 1),
    ("001", 2),
    ("0001", 3),
    ("0000 11", 4),
    ("0000 101", 5),
    ("0000 100", 6),
    ("0000 011", 7),
    ("0000 0101 1", 8),
    ("0000 0101 0", 9),
    ("0000 0100 1", 10),
    ("0000 0100 01", 11),
    ("0000 0100 00", 12),
    ("0000 0011 11", 13),
    ("0000 0011 10", 14),
    ("0000 0011 01", 15),
    ("0000 0011 00", 16),
];

/// Table B.12.
const DC_SIZE_LUMINANCE: [Code; 12] = [
    ("100", 0),
    ("00", 1),
    ("01", 2),
    ("101", 3),
    ("110", 4),
    ("1110", 5),
    ("1111 0", 6),
    ("1111 10", 7),
    ("1111 110", 8),
    ("1111 1110", 9),
    ("1111 1111 0", 10),
    ("1111 1111 1", 11),
];

/// Table B.13.
const DC_SIZE_CHROMINANCE: [Code; 12] = [
    ("00", 0),
    ("01", 1),
    ("10", 2),
    ("110", 3),
    ("1110", 4),
    ("1111 0", 5),
    ("1111 10", 6),
    ("1111 110", 7),
    ("1111 1110", 8),
    ("1111 1111 0", 9),
    ("1111 1111 10", 10),
    ("1111 1111 11", 11),
];

/// A run of zeros and the level after it, as a table value. Levels start at 1.
const fn rl(run: u16, level: u16) -> u16 {
    run << 8 | level
}
const END_OF_BLOCK: u16 = 0;
const ESCAPE: u16 = u16::MAX;

/// Table B.14 without the codes it shares with B.15. A sign bit follows every run and level.
/// The code for run 0, level 1 is the one for any coefficient but a non-intra block's first.
const COEFFICIENTS_ZERO: [Code; 53] = [
    ("10", END_OF_BLOCK),
    ("11", rl(0, 1)),
    ("011", rl(1, 1)),
    ("0100", rl(0, 2)),
    ("0101", rl(2, 1)),
    ("0010 1", rl(0, 3)),
    ("0011 1", rl(3, 1)),
    ("0011 0", rl(4, 1)),
    ("0001 10", rl(1, 2)),
    ("0001 11", rl(5, 1)),
    ("0001 01", rl(6, 1)),
    ("0001 00", rl(7, 1)),
    ("0000 110", rl(0, 4)),
    ("0000 100", rl(2, 2)),
    ("0000 111", rl(8, 1)),
    ("0000 101", rl(9, 1)),
    ("0000 01", ESCAPE),
    ("0010 0110", rl(0, 5)),
    ("0010 0001", rl(0, 6)),
    ("0010 0101", rl(1, 3)),
    ("0010 0100", rl(3, 2)),
    ("0010 0111", rl(10, 1)),
    ("0010 0011", rl(11, 1)),
    ("0010 0010", rl(12, 1)),
    ("0010 0000", rl(13, 1)),
    ("0000 0010 10", rl(0, 7)),
    ("0000 0011 00", rl(1, 4)),
    ("0000 0010 11", rl(2, 3)),
    ("0000 0011 11", rl(4, 2)),
    ("0000 0010 01", rl(5, 2)),
    ("0000 0011 10", rl(14, 1)),
    ("0000 0011 01", rl(15, 1)),
    ("0000 0010 00", rl(16, 1)),
    ("0000 0001 1101", rl(0, 8)),
    ("0000 0001 1000", rl(0, 9)),
    ("0000 0001 0011", rl(0, 10)),
    ("0000 0001 0000", rl(0, 11)),
    ("0000 0001 1011", rl(1, 5)),
    ("0000 0001 0100", rl(2, 4)),
    ("0000 0000 1101 0", rl(0, 12)),
    ("0000 0000 1100 1", rl(0, 13)),
    ("0000 0000 1100 0", rl(0, 14)),
    ("0000 0000 1011 1", rl(0, 15)),
    ("0000 0001 1100", rl(3, 3)),
    ("0000 0001 0010", rl(4, 3)),
    ("0000 0001 1110", rl(6, 2)),
    ("0000 0001 0101", rl(7, 2)),
    ("0000 0001 0001", rl(8, 2)),
    ("0000 0001 1111", rl(17, 1)),
    ("0000 0001 1010", rl(18, 1)),
    ("0000 0001 1001", rl(19, 1)),
    ("0000 0001 0111", rl(20, 1)),
    ("0000 0001 0110", rl(21, 1)),
];

/// Table B.15 without the codes it shares with B.14.
const COEFFICIENTS_ONE: [Code; 53] = [
    ("0110", END_OF_BLOCK),
    ("10", rl(0, 1)),
    ("010", rl(1, 1)),
    ("110", rl(0, 2)),
    ("0010 1", rl(2, 1)),
    ("0111", rl(0, 3)),
    ("0011 1", rl(3, 1)),
    ("0001 10", rl(4, 1)),
    ("0011 0", rl(1, 2)),
    ("0001 11", rl(5, 1)),
    ("0000 110", rl(6, 1)),
    ("0000 100", rl(7, 1)),
    ("1110 0", rl(0, 4)),
    ("0000 111", rl(2, 2)),
    ("0000 101", rl(8, 1)),
    ("1111 000", rl(9, 1)),
    ("0000 01", ESCAPE),
    ("1110 1", rl(0, 5)),
    ("0001 01", rl(0, 6)),
    ("1111 001", rl(1, 3)),
    ("0010 0110", rl(3, 2)),
    ("1111 010", rl(10, 1)),
    ("0010 0001", rl(11, 1)),
    ("0010 0101", rl(12, 1)),
    ("0010 0100", rl(13, 1)),
    ("0001 00", rl(0, 7)),
    ("0010 0111", rl(1, 4)),
    ("1111 1100", rl(2, 3)),
    ("1111 1101", rl(4, 2)),
    ("0000 0010 0", rl(5, 2)),
    ("0000 0010 1", rl(14, 1)),
    ("0000 0011 1", rl(15, 1)),
    ("0000 0011 01", rl(16, 1)),
    ("1111 011", rl(0, 8)),
    ("1111 100", rl(0, 9)),
    ("0010 0011", rl(0, 10)),
    ("0010 0010", rl(0, 11)),
    ("0010 0000", rl(1, 5)),
    ("0000 0011 00", rl(2, 4)),
    ("0000 0001 1100", rl(3, 3)),
    ("0000 0001 0010", rl(4, 3)),
    ("0000 0001 1110", rl(6, 2)),
    ("0000 0001 0101", rl(7, 2)),
    ("0000 0001 0001", rl(8, 2)),
    ("0000 0001 1111", rl(17, 1)),
    ("0000 0001 1010", rl(18, 1)),
    ("0000 0001 1001", rl(19, 1)),
    ("0000 0001 0111", rl(20, 1)),
    ("0000 0001 0110", rl(21, 1)),
    ("1111 1010", rl(0, 12)),
    ("1111 1011", rl(0, 13)),
    ("1111 1110", rl(0, 14)),
    ("1111 1111", rl(0, 15)),
];

/// The long codes that tables B.14 and B.15 have in common.
const COEFFICIENTS_SHARED: [Code; 60] = [
    ("0000 0000 1011 0", rl(1, 6)),
    ("0000 0000 1010 1", rl(1, 7)),
    ("0000 0000 1010 0", rl(2, 5)),
    ("0000 0000 1001 1", rl(3, 4)),
    ("0000 0000 1001 0", rl(5, 3)),
    ("0000 0000 1000 1", rl(9, 2)),
    ("0000 0000 1000 0", rl(10, 2)),
    ("0000 0000 1111 1", rl(22, 1)),
    ("0000 0000 1111 0", rl(23, 1)),
    ("0000 0000 1110 1", rl(24, 1)),
    ("0000 0000 1110 0", rl(25, 1)),
    ("0000 0000 1101 1", rl(26, 1)),
    ("0000 0000 0111 11", rl(0, 16)),
    ("0000 0000 0111 10", rl(0, 17)),
    ("0000 0000 0111 01", rl(0, 18)),
    ("0000 0000 0111 00", rl(0, 19)),
    ("0000 0000 0110 11", rl(0, 20)),
    ("0000 0000 0110 10", rl(0, 21)),
    ("0000 0000 0110 01", rl(0, 22)),
    ("0000 0000 0110 00", rl(0, 23)),
    ("0000 0000 0101 11", rl(0, 24)),
    ("0000 0000 0101 10", rl(0, 25)),
    ("0000 0000 0101 01", rl(0, 26)),
    ("0000 0000 0101 00", rl(0, 27)),
    ("0000 0000 0100 11", rl(0, 28)),
    ("0000 0000 0100 10", rl(0, 29)),
    ("0000 0000 0100 01", rl(0, 30)),
    ("0000 0000 0100 00", rl(0, 31)),
    ("0000 0000 0011 000", rl(0, 32)),
    ("0000 0000 0010 111", rl(0, 33)),
    ("0000 0000 0010 110", rl(0, 34)),
    ("0000 0000 0010 101", rl(0, 35)),
    ("0000 0000 0010 100", rl(0, 36)),
    ("0000 0000 0010 011", rl(0, 37)),
    ("0000 0000 0010 010", rl(0, 38)),
    ("0000 0000 0010 001", rl(0, 39)),
    ("0000 0000 0010 000", rl(0, 40)),
    ("0000 0000 0011 111", rl(1, 8)),
    ("0000 0000 0011 110", rl(1, 9)),
    ("0000 0000 0011 101", rl(1, 10)),
    ("0000 0000 0011 100", rl(1, 11)),
    ("0000 0000 0011 011", rl(1, 12)),
    ("0000 0000 0011 010", rl(1, 13)),
    ("0000 0000 0011 001", rl(1, 14)),
    ("0000 0000 0001 0011", rl(1, 15)),
    ("0000 0000 0001 0010", rl(1, 16)),
    ("0000 0000 0001 0001", rl(1, 17)),
    ("0000 0000 0001 0000", rl(1, 18)),
    ("0000 0000 0001 0100", rl(6, 3)),
    ("0000 0000 0001 1010", rl(11, 2)),
    ("0000 0000 0001 1001", rl(12, 2)),
    ("0000 0000 0001 1000", rl(13, 2)),
    ("0000 0000 0001 0111", rl(14, 2)),
    ("0000 0000 0001 0110", rl(15, 2)),
    ("0000 0000 0001 0101", rl(16, 2)),
    ("0000 0000 0001 1111", rl(27, 1)),
    ("0000 0000 0001 1110", rl(28, 1)),
    ("0000 0000 0001 1101", rl(29, 1)),
    ("0000 0000 0001 1100", rl(30, 1)),
    ("0000 0000 0001 1011", rl(31, 1)),
];

/// A coefficient table in two parts, to keep it small: codes of up to `FAST_BITS` bits, and the
/// longer ones, which all start with `SLOW_ZEROS` zeros and have at most 16 bits.
pub(crate) struct CoefficientTable {
    fast: [Entry; 1 << FAST_BITS],
    slow: [Entry; 1 << (16 - SLOW_ZEROS)],
}
const FAST_BITS: u32 = 12;
const SLOW_ZEROS: u32 = 8;

const fn coefficient_table(own: &[Code]) -> CoefficientTable {
    CoefficientTable {
        fast: table(own),
        slow: add(
            add(table(&[]), own, SLOW_ZEROS),
            &COEFFICIENTS_SHARED,
            SLOW_ZEROS,
        ),
    }
}

static ADDRESS_INCREMENT_TABLE: [Entry; 1 << 11] = table(&ADDRESS_INCREMENT);
static MACROBLOCK_TYPE_I_TABLE: [Entry; 1 << 2] = table(&MACROBLOCK_TYPE_I);
static MACROBLOCK_TYPE_P_TABLE: [Entry; 1 << 6] = table(&MACROBLOCK_TYPE_P);
static MACROBLOCK_TYPE_B_TABLE: [Entry; 1 << 6] = table(&MACROBLOCK_TYPE_B);
static CODED_BLOCK_PATTERN_TABLE: [Entry; 1 << 9] = table(&CODED_BLOCK_PATTERN);
static DMVECTOR_TABLE: [Entry; 1 << 2] = table(&DMVECTOR);
static MOTION_CODE_TABLE: [Entry; 1 << 10] = table(&MOTION_CODE);
static DC_LUMINANCE_TABLE: [Entry; 1 << 9] = table(&DC_SIZE_LUMINANCE);
static DC_CHROMINANCE_TABLE: [Entry; 1 << 10] = table(&DC_SIZE_CHROMINANCE);
/// Table B.14, "DCT coefficients table zero".
pub(crate) static TABLE_ZERO: CoefficientTable = coefficient_table(&COEFFICIENTS_ZERO);
/// Table B.15, "DCT coefficients table one".
pub(crate) static TABLE_ONE: CoefficientTable = coefficient_table(&COEFFICIENTS_ONE);

/// How far the next macroblock is from the last one, escapes added up.
pub(crate) fn macroblock_address_increment(r: &mut BitReader) -> Syntax<usize> {
    let mut total = 0usize;
    loop {
        let code = lookup(r, &ADDRESS_INCREMENT_TABLE);
        match code.ok_or("invalid macroblock address code")? {
            MACROBLOCK_ESCAPE => total = total.saturating_add(33),
            n => return Ok(total.saturating_add(n.into())),
        }
    }
}

/// The flags (see `macroblock`) of the next macroblock's type.
pub(crate) fn macroblock_type(r: &mut BitReader, picture: PictureType) -> Syntax<u16> {
    let code = match picture {
        PictureType::I => lookup(r, &MACROBLOCK_TYPE_I_TABLE),
        PictureType::P => lookup(r, &MACROBLOCK_TYPE_P_TABLE),
        PictureType::B => lookup(r, &MACROBLOCK_TYPE_B_TABLE),
    };
    code.ok_or("invalid macroblock type")
}

/// Which of the six blocks are sent; the first one is the highest of six bits.
pub(crate) fn coded_block_pattern(r: &mut BitReader) -> Syntax<u16> {
    lookup(r, &CODED_BLOCK_PATTERN_TABLE).ok_or("invalid coded block pattern")
}

/// Table B.11: a dual prime vector's correction, -1 to 1.
pub(crate) fn dmvector(r: &mut BitReader) -> Syntax<i32> {
    let code = lookup(r, &DMVECTOR_TABLE).ok_or("invalid dual prime vector")?;
    Ok(i32::from(code) - 1)
}

/// Table B.10 with its sign.
pub(crate) fn motion_code(r: &mut BitReader) -> Syntax<i32> {
    const INVALID: &str = "invalid motion code";
    let magnitude = i32::from(lookup(r, &MOTION_CODE_TABLE).ok_or(INVALID)?);
    let negative = magnitude != 0 && r.flag().ok_or(INVALID)?;
    Ok(if negative { -magnitude } else { magnitude })
}

/// The difference between a block's DC value and its predictor (7.2.1).
pub(crate) fn dc_difference(r: &mut BitReader, luma: bool) -> Syntax<i32> {
    const INVALID: &str = "invalid DC coefficient code";
    let size = if luma {
        lookup(r, &DC_LUMINANCE_TABLE)
    } else {
        lookup(r, &DC_CHROMINANCE_TABLE)
    };
    let size = u32::from(size.ok_or(INVALID)?);
    if size == 0 {
        return Ok(0);
    }
    let value = r.read(size).ok_or(INVALID)? as i32;
    // The lower half of the range stands for the negative values.
    let negative = value < 1 << (size - 1);
    Ok(if negative {
        value + 1 - (1 << size)
    } else {
        value
    })
}

/// The first run and level of a block that is not intra. Such a block is never empty, so the code
/// that would end it stands for run 0, level 1 instead.
pub(crate) fn first_coefficient(
    r: &mut BitReader,
    table: &CoefficientTable,
) -> Syntax<Option<(usize, i32)>> {
    match r.peek(2) {
        bits @ 2.. => {
            r.skip(2).ok_or("invalid DCT coefficient code")?;
            Ok(Some((0, if bits == 3 { -1 } else { 1 })))
        }
        _ => coefficient(r, table),
    }
}

/// The next run of zeros and the level after it, or `None` at the end of the block.
#[inline]
pub(crate) fn coefficient(
    r: &mut BitReader,
    table: &CoefficientTable,
) -> Syntax<Option<(usize, i32)>> {
    const INVALID: &str = "invalid DCT coefficient code";
    let bits = r.peek(16) as usize;
    let mut entry = table.fast[bits >> (16 - FAST_BITS)];
    if entry.len == 0 && bits < table.slow.len() {
        entry = table.slow[bits];
    }
    if entry.len == 0 {
        return Err(INVALID);
    }
    r.skip(entry.len.into()).ok_or(INVALID)?;
    match entry.value {
        END_OF_BLOCK => Ok(None),
        ESCAPE => {
            let run = r.read(6).ok_or(INVALID)? as usize;
            let level = r.read(12).ok_or(INVALID)? as i32;
            match level {
                0 | 2048 => Err("forbidden DCT coefficient level"),
                2049.. => Ok(Some((run, level - 4096))),
                _ => Ok(Some((run, level))),
            }
        }
        value => {
            let level = i32::from(value & 0xFF);
            let negative = r.flag().ok_or(INVALID)?;
            let run = usize::from(value >> 8);
            Ok(Some((run, if negative { -level } else { level })))
        }
    }
}

/// A code to write; `len` 0 means that the table has none for the value.
#[derive(Clone, Copy)]
struct Word {
    bits: u16,
    len: u8,
}

/// `codes` indexed by value, for writing.
const fn words<const SIZE: usize>(codes: &[Code]) -> [Word; SIZE] {
    let mut words = [Word { bits: 0, len: 0 }; SIZE];
    let mut i = 0;
    while i < codes.len() {
        let (bits, len) = parse(codes[i].0);
        words[codes[i].1 as usize] = Word {
            bits: bits as u16,
            len: len as u8,
        };
        i += 1;
    }
    words
}

impl BitWriter {
    #[inline]
    fn word(&mut self, word: Word) {
        debug_assert!(word.len > 0, "a value without a code");
        self.put(word.bits.into(), word.len.into());
    }
}

/// The longest run and the highest level that tables B.14 and B.15 have codes for.
const RUNS: usize = 32;
const LEVELS: usize = 40;

/// One of the coefficient tables for writing, by run and level.
pub(crate) struct CoefficientWords {
    levels: [[Word; LEVELS + 1]; RUNS],
    end_of_block: Word,
    escape: Word,
}

const fn coefficient_words(own: &[Code]) -> CoefficientWords {
    const NONE: Word = Word { bits: 0, len: 0 };
    let mut words = CoefficientWords {
        levels: [[NONE; LEVELS + 1]; RUNS],
        end_of_block: NONE,
        escape: NONE,
    };
    let mut i = 0;
    while i < own.len() + COEFFICIENTS_SHARED.len() {
        let (code, value) = if i < own.len() {
            own[i]
        } else {
            COEFFICIENTS_SHARED[i - own.len()]
        };
        let (bits, len) = parse(code);
        let word = Word {
            bits: bits as u16,
            len: len as u8,
        };
        match value {
            END_OF_BLOCK => words.end_of_block = word,
            ESCAPE => words.escape = word,
            _ => words.levels[(value >> 8) as usize][(value & 0xFF) as usize] = word,
        }
        i += 1;
    }
    words
}

static ADDRESS_INCREMENT_WORDS: [Word; 34] = words(&ADDRESS_INCREMENT);
static MACROBLOCK_TYPE_I_WORDS: [Word; 32] = words(&MACROBLOCK_TYPE_I);
static MACROBLOCK_TYPE_P_WORDS: [Word; 32] = words(&MACROBLOCK_TYPE_P);
static CODED_BLOCK_PATTERN_WORDS: [Word; 64] = words(&CODED_BLOCK_PATTERN);
static MOTION_CODE_WORDS: [Word; 17] = words(&MOTION_CODE);
static DC_LUMINANCE_WORDS: [Word; 12] = words(&DC_SIZE_LUMINANCE);
static DC_CHROMINANCE_WORDS: [Word; 12] = words(&DC_SIZE_CHROMINANCE);
/// Table B.14 for writing.
pub(crate) static WORDS_ZERO: CoefficientWords = coefficient_words(&COEFFICIENTS_ZERO);
/// Table B.15 for writing.
pub(crate) static WORDS_ONE: CoefficientWords = coefficient_words(&COEFFICIENTS_ONE);

/// The counterparts of the functions above. They write what those read.
pub(crate) fn write_address_increment(w: &mut BitWriter, mut increment: usize) {
    while increment > 33 {
        w.word(ADDRESS_INCREMENT_WORDS[MACROBLOCK_ESCAPE as usize]);
        increment -= 33;
    }
    w.word(ADDRESS_INCREMENT_WORDS[increment]);
}

/// Not for B pictures, which the encoder does not make.
pub(crate) fn write_macroblock_type(w: &mut BitWriter, intra_picture: bool, flags: u16) {
    let words = if intra_picture {
        &MACROBLOCK_TYPE_I_WORDS
    } else {
        &MACROBLOCK_TYPE_P_WORDS
    };
    w.word(words[usize::from(flags)]);
}

pub(crate) fn write_coded_block_pattern(w: &mut BitWriter, pattern: usize) {
    w.word(CODED_BLOCK_PATTERN_WORDS[pattern]);
}

pub(crate) fn write_motion_code(w: &mut BitWriter, code: i32) {
    w.word(MOTION_CODE_WORDS[code.unsigned_abs() as usize]);
    if code != 0 {
        w.put((code < 0).into(), 1);
    }
}

pub(crate) fn write_dc_difference(w: &mut BitWriter, luma: bool, difference: i32) {
    let size = 32 - difference.unsigned_abs().leading_zeros();
    let words = if luma {
        &DC_LUMINANCE_WORDS
    } else {
        &DC_CHROMINANCE_WORDS
    };
    w.word(words[size as usize]);
    let value = if difference < 0 {
        difference + (1 << size) - 1
    } else {
        difference
    };
    w.put(value as u32, size);
}

/// `level` is -2047 to 2047 and not 0. `first` is for the first one of a block that is not intra.
#[inline]
pub(crate) fn write_coefficient(
    w: &mut BitWriter,
    words: &CoefficientWords,
    first: bool,
    run: usize,
    level: i32,
) {
    debug_assert!(level != 0 && level.abs() < 2048 && run < 64);
    let sign = u32::from(level < 0);
    let magnitude = level.unsigned_abs() as usize;
    if first && run == 0 && magnitude == 1 {
        return w.put(0b10 | sign, 2);
    }
    let word = words.levels.get(run).and_then(|l| l.get(magnitude));
    match word {
        Some(word) if word.len > 0 => {
            w.put(u32::from(word.bits) << 1 | sign, u32::from(word.len) + 1);
        }
        _ => {
            w.word(words.escape);
            w.put((run as u32) << 12 | (level & 0xFFF) as u32, 18);
        }
    }
}

pub(crate) fn write_end_of_block(w: &mut BitWriter, words: &CoefficientWords) {
    w.word(words.end_of_block);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::BTreeSet;

    /// Collects bits written as text, spaces ignored, for slices made by hand.
    #[derive(Default)]
    pub(crate) struct Bits(String);

    impl Bits {
        pub(crate) fn put(&mut self, bits: &str) -> &mut Self {
            self.0.extend(bits.chars().filter(|c| *c != ' '));
            self
        }

        pub(crate) fn number(&mut self, value: u32, len: usize) -> &mut Self {
            self.put(&format!("{value:0len$b}"))
        }

        pub(crate) fn bytes(&self) -> Vec<u8> {
            let chunks = self.0.as_bytes().chunks(8);
            chunks
                .map(|c| (0..8).fold(0, |v, i| v << 1 | u8::from(c.get(i) == Some(&b'1'))))
                .collect()
        }
    }

    /// Checks that no code starts another one, and that the prefixes no code starts with are
    /// exactly `unused` (the codes the standard leaves out). Together: the table is complete.
    fn check(name: &str, codes: &[Code], unused: &[&str]) {
        let all = codes.iter().map(|c| c.0).chain(unused.iter().copied());
        let all: Vec<String> = all.map(|c| c.replace(' ', "")).collect();
        for (i, a) in all.iter().enumerate() {
            for (j, b) in all.iter().enumerate() {
                assert!(i == j || !b.starts_with(a.as_str()), "{name}: {a} and {b}");
            }
        }
        // Prefix-free codes that fill the whole code space leave nothing undefined.
        let filled: u32 = all.iter().map(|c| 1 << (16 - c.len())).sum();
        assert_eq!(filled, 1 << 16, "{name}");
    }

    fn both(own: &[Code]) -> Vec<Code> {
        [own, &COEFFICIENTS_SHARED].concat()
    }

    #[test]
    fn tables_are_complete_and_prefix_free() {
        check(
            "B.1",
            &ADDRESS_INCREMENT,
            // Includes MPEG-1's macroblock stuffing, 0000 0001 111.
            &[
                "0000 0000",
                "0000 0001 1",
                "0000 0001 01",
                "0000 0001 001",
                "0000 0010",
            ],
        );
        check("B.2", &MACROBLOCK_TYPE_I, &["00"]);
        check("B.3", &MACROBLOCK_TYPE_P, &["0000 00"]);
        check("B.4", &MACROBLOCK_TYPE_B, &["0000 00"]);
        // The first of these stands for no block at all in the other chroma formats.
        let unused = ["0000 0000 1", "0000 0000 0"];
        check("B.9", &CODED_BLOCK_PATTERN, &unused);
        check("B.11", &DMVECTOR, &[]);
        check("B.10", &MOTION_CODE, &["0000 000", "0000 0010"]);
        check("B.12", &DC_SIZE_LUMINANCE, &[]);
        check("B.13", &DC_SIZE_CHROMINANCE, &[]);
        check("B.14", &both(&COEFFICIENTS_ZERO), &["0000 0000 0000"]);
        check(
            "B.15",
            &both(&COEFFICIENTS_ONE),
            &[
                "0000 0000 0000",
                "0000 0000 1011 1",
                "0000 0000 1100",
                "0000 0000 1101 0",
                "0000 0001 0000",
                "0000 0001 0011",
                "0000 0001 0100",
                "0000 0001 1000",
                "0000 0001 1011",
                "0000 0001 1101",
            ],
        );
    }

    #[test]
    fn tables_hold_every_value_once() {
        let values = |codes: &[Code]| {
            let set: BTreeSet<u16> = codes.iter().map(|c| c.1).collect();
            assert_eq!(set.len(), codes.len());
            set
        };
        assert_eq!(values(&ADDRESS_INCREMENT), (0..=33).collect());
        assert_eq!(values(&MOTION_CODE), (0..=16).collect());
        assert_eq!(values(&CODED_BLOCK_PATTERN), (1..=63).collect());
        assert_eq!(values(&DMVECTOR), (0..=2).collect());
        let intra = [INTRA, QUANT | INTRA];
        assert_eq!(values(&MACROBLOCK_TYPE_I), intra.into());
        // Every combination but a change of scale without blocks to use it on, and in P pictures
        // the one that a skipped macroblock stands for.
        let with_blocks = |motion: &[u16]| {
            let coded = motion
                .iter()
                .flat_map(|m| [m | PATTERN, m | PATTERN | QUANT]);
            coded.chain(intra).collect::<BTreeSet<u16>>()
        };
        let mut p = with_blocks(&[0, FORWARD]);
        p.insert(FORWARD);
        assert_eq!(values(&MACROBLOCK_TYPE_P), p);
        let motion = [FORWARD, BACKWARD, FORWARD | BACKWARD];
        let mut b = with_blocks(&motion);
        b.extend(motion);
        assert_eq!(values(&MACROBLOCK_TYPE_B), b);
        assert_eq!(values(&DC_SIZE_LUMINANCE), (0..=11).collect());
        assert_eq!(values(&DC_SIZE_CHROMINANCE), (0..=11).collect());

        // Both coefficient tables cover the same runs, each up to the same level.
        let mut pairs: BTreeSet<u16> = [END_OF_BLOCK, ESCAPE].into();
        for run in 0..=31 {
            let top = match run {
                0 => 40,
                1 => 18,
                2 => 5,
                3 => 4,
                4..=6 => 3,
                7..=16 => 2,
                _ => 1,
            };
            pairs.extend((1..=top).map(|level| rl(run, level)));
        }
        assert_eq!(values(&both(&COEFFICIENTS_ZERO)), pairs);
        assert_eq!(values(&both(&COEFFICIENTS_ONE)), pairs);
    }

    #[test]
    fn every_coefficient_code_is_read_back() {
        for (table, own) in [
            (&TABLE_ZERO, &COEFFICIENTS_ZERO),
            (&TABLE_ONE, &COEFFICIENTS_ONE),
        ] {
            for (code, value) in both(own) {
                let r = |rest: &str| {
                    let data = Bits::default().put(code).put(rest).put("1").bytes();
                    coefficient(&mut BitReader::new(&data), table)
                };
                let (run, level) = ((value >> 8) as usize, i32::from(value & 0xFF));
                match value {
                    END_OF_BLOCK => assert_eq!(r(""), Ok(None)),
                    ESCAPE => {
                        assert_eq!(r("111110 000000000001"), Ok(Some((62, 1))));
                        assert_eq!(r("000000 011111111111"), Ok(Some((0, 2047))));
                        assert_eq!(r("000001 100000000001"), Ok(Some((1, -2047))));
                        assert_eq!(r("000001 111111111111"), Ok(Some((1, -1))));
                        assert!(r("000001 100000000000").is_err());
                        assert!(r("000001 000000000000").is_err());
                    }
                    _ => {
                        assert_eq!(r("0"), Ok(Some((run, level))), "{code}");
                        assert_eq!(r("1"), Ok(Some((run, -level))), "{code}");
                    }
                }
            }
            assert!(coefficient(&mut BitReader::new(&[0, 0, 0]), table).is_err());
            assert!(coefficient(&mut BitReader::new(&[]), table).is_err());
        }
    }

    #[test]
    fn a_block_that_is_not_intra_starts_with_its_own_code_for_one() {
        for (bits, expected) in [
            ("10 10", (0, 1)),
            ("11 10", (0, -1)),
            ("011 0 10", (1, 1)),
            ("0100 1 10", (0, -2)),
        ] {
            let data = Bits::default().put(bits).bytes();
            let mut r = BitReader::new(&data);
            assert_eq!(first_coefficient(&mut r, &TABLE_ZERO), Ok(Some(expected)));
            assert_eq!(coefficient(&mut r, &TABLE_ZERO), Ok(None));
        }
        let mut nothing = BitReader::new(&[]);
        assert!(first_coefficient(&mut nothing, &TABLE_ZERO).is_err());
    }

    #[test]
    fn other_codes_are_read_back() {
        for (code, value) in ADDRESS_INCREMENT {
            let data = Bits::default()
                .put("0000 0001 000")
                .put(code)
                .put("1")
                .bytes();
            let expected = if value == MACROBLOCK_ESCAPE {
                33 + 33 + 1
            } else {
                33 + usize::from(value)
            };
            let read = macroblock_address_increment(&mut BitReader::new(&data));
            assert_eq!(read, Ok(expected));
        }
        for (code, value) in CODED_BLOCK_PATTERN {
            let data = Bits::default().put(code).put("1").bytes();
            let read = coded_block_pattern(&mut BitReader::new(&data));
            assert_eq!(read, Ok(value));
        }
        for (codes, kind) in [
            (&MACROBLOCK_TYPE_I[..], PictureType::I),
            (&MACROBLOCK_TYPE_P, PictureType::P),
            (&MACROBLOCK_TYPE_B, PictureType::B),
        ] {
            for &(code, value) in codes {
                let data = Bits::default().put(code).put("1").bytes();
                let read = macroblock_type(&mut BitReader::new(&data), kind);
                assert_eq!(read, Ok(value));
            }
        }
        for (code, value) in [("11", -1), ("0", 0), ("10", 1)] {
            let data = Bits::default().put(code).put("1").bytes();
            assert_eq!(dmvector(&mut BitReader::new(&data)), Ok(value));
        }
        for (code, value) in MOTION_CODE.into_iter().skip(1) {
            let data = Bits::default().put(code).put("1").bytes();
            let read = motion_code(&mut BitReader::new(&data));
            assert_eq!(read, Ok(-i32::from(value)));
        }
        for (codes, luma) in [(DC_SIZE_LUMINANCE, true), (DC_SIZE_CHROMINANCE, false)] {
            for (code, size) in codes.into_iter().skip(1) {
                let top = 1 << (size - 1);
                for (bits, expected) in [
                    (0, 1 - 2 * top),
                    (top - 1, -top),
                    (top, top),
                    (2 * top - 1, 2 * top - 1),
                ] {
                    let mut data = Bits::default();
                    data.put(code).number(bits as u32, size.into());
                    let read = dc_difference(&mut BitReader::new(&data.bytes()), luma);
                    assert_eq!(read, Ok(expected), "size {size}");
                }
            }
        }
    }

    #[test]
    fn what_is_written_is_read_back() {
        /// Checks that `read` gives `value` and reads exactly what `write` wrote.
        fn check<T: PartialEq + std::fmt::Debug>(
            value: T,
            write: impl Fn(&mut BitWriter),
            read: impl Fn(&mut BitReader) -> Syntax<T>,
        ) {
            let mut w = BitWriter::default();
            write(&mut w);
            let len = w.len();
            w.put(0xABCD, 16);
            let data = w.finish();
            let mut r = BitReader::new(&data);
            assert_eq!(read(&mut r), Ok(value));
            assert_eq!(r.read(16), Some(0xABCD));
            assert!(r.bytes_read() as u64 == (len + 16).div_ceil(8));
        }
        for n in 1..=300 {
            check(
                n,
                |w| write_address_increment(w, n),
                macroblock_address_increment,
            );
        }
        for (intra, codes, kind) in [
            (true, &MACROBLOCK_TYPE_I[..], PictureType::I),
            (false, &MACROBLOCK_TYPE_P, PictureType::P),
        ] {
            for &(_, flags) in codes {
                let read = |r: &mut BitReader| macroblock_type(r, kind);
                check(flags, |w| write_macroblock_type(w, intra, flags), read);
            }
        }
        for n in 1..64 {
            check(
                n as u16,
                |w| write_coded_block_pattern(w, n),
                coded_block_pattern,
            );
        }
        for code in -16..=16 {
            check(code, |w| write_motion_code(w, code), motion_code);
        }
        for luma in [true, false] {
            for d in -2047..=2047 {
                let read = |r: &mut BitReader| dc_difference(r, luma);
                check(d, |w| write_dc_difference(w, luma, d), read);
            }
        }
        for (words, table) in [(&WORDS_ZERO, &TABLE_ZERO), (&WORDS_ONE, &TABLE_ONE)] {
            check(
                None,
                |w| write_end_of_block(w, words),
                |r| coefficient(r, table),
            );
            for run in 0..64 {
                for level in (-2047..=2047).filter(|&l| l != 0) {
                    let value = Some((run, level));
                    let write = |w: &mut BitWriter| write_coefficient(w, words, false, run, level);
                    check(value, write, |r| coefficient(r, table));
                }
            }
        }
        for level in [-2047, -40, -2, -1, 1, 2, 3, 41] {
            for run in [0, 1, 31, 32, 63] {
                let write = |w: &mut BitWriter| write_coefficient(w, &WORDS_ZERO, true, run, level);
                let read = |r: &mut BitReader| first_coefficient(r, &TABLE_ZERO);
                check(Some((run, level)), write, read);
            }
        }
    }
}
