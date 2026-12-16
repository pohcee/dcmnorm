//! A macroblock as it is sent: its syntax elements, what its neighbours must know of it, and how
//! it is written (7.3.5, with the contexts of 9.3.3.1.1).

use super::cabac::{
    write_coded_block_flag, write_levels, write_mvd, Bins, CHROMA_AC, CHROMA_DC, LUMA_4X4,
    LUMA_8X8, LUMA_AC, LUMA_DC,
};
use super::motion::Vector;

/// How an inter macroblock is split into parts with vectors of their own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Shape {
    Whole,
    /// 16x8, one above the other.
    Rows,
    /// 8x16, side by side.
    Columns,
    /// 8x8.
    Quarters,
}

impl Shape {
    /// Place and size of each part in 4x4 blocks: x, y, width, height.
    pub(super) fn parts(self) -> &'static [[usize; 4]] {
        match self {
            Shape::Whole => &[[0, 0, 4, 4]],
            Shape::Rows => &[[0, 0, 4, 2], [0, 2, 4, 2]],
            Shape::Columns => &[[0, 0, 2, 4], [2, 0, 2, 4]],
            Shape::Quarters => &[[0, 0, 2, 2], [2, 0, 2, 2], [0, 2, 2, 2], [2, 2, 2, 2]],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Skip,
    Inter(Shape),
    /// Intra_4x4 or Intra_8x8, as `MbInfo::large_transform` says.
    IntraBlocks,
    /// With its prediction mode.
    Intra16(u8),
    /// Samples as they are.
    Pcm,
}

/// What other macroblocks need to know of one. Blocks are 4x4 and count row by row.
#[derive(Debug, Clone, Copy)]
pub(super) struct MbInfo {
    pub(super) kind: Kind,
    pub(super) qp: i32,
    /// transform_size_8x8_flag.
    pub(super) large_transform: bool,
    /// A bit for each luma block with coefficients, those of a 8x8 block for all four.
    pub(super) coded: u16,
    /// The same for the AC coefficients of the four blocks of Cb and Cr.
    pub(super) chroma_coded: [u8; 2],
    /// Whether there are DC coefficients: of an Intra_16x16 macroblock's luma, Cb, Cr.
    pub(super) dc_coded: [bool; 3],
    /// coded_block_pattern: a bit for each 8x8 block; chroma has nothing, DC, or DC and AC.
    pub(super) luma_pattern: u8,
    pub(super) chroma_pattern: u8,
    pub(super) chroma_mode: u8,
    /// The modes of `IntraBlocks`, and DC for all others.
    pub(super) modes: [u8; 16],
    pub(super) vectors: [Vector; 16],
    /// By how much they are off from their prediction, at most 255.
    pub(super) differences: [[u8; 2]; 16],
}

impl MbInfo {
    pub(super) fn new(kind: Kind, qp: i32) -> Self {
        MbInfo {
            kind,
            qp,
            large_transform: false,
            coded: 0,
            chroma_coded: [0; 2],
            dc_coded: [false; 3],
            luma_pattern: 0,
            chroma_pattern: 0,
            chroma_mode: 0,
            modes: [super::intra::DC; 16],
            vectors: [[0; 2]; 16],
            differences: [[0; 2]; 16],
        }
    }

    pub(super) fn is_intra(&self) -> bool {
        !matches!(self.kind, Kind::Skip | Kind::Inter(_))
    }

    /// Sets the vector of a part.
    pub(super) fn set_vector(&mut self, [x, y, width, height]: [usize; 4], vector: Vector) {
        for row in y..y + height {
            self.vectors[4 * row + x..][..width].fill(vector);
        }
    }

    fn set_difference(&mut self, [x, y, width, height]: [usize; 4], difference: [u8; 2]) {
        for row in y..y + height {
            self.differences[4 * row + x..][..width].fill(difference);
        }
    }
}

/// The macroblocks next to one, as far as they exist.
#[derive(Clone, Copy, Default)]
pub(super) struct Neighbours<'a> {
    pub(super) left: Option<&'a MbInfo>,
    pub(super) above: Option<&'a MbInfo>,
    pub(super) above_left: Option<&'a MbInfo>,
    pub(super) above_right: Option<&'a MbInfo>,
}

impl<'a> Neighbours<'a> {
    /// The macroblock that holds block (`x`, `y`), which may be one outside the current one, and
    /// the number of the block in it.
    #[inline(always)]
    fn block(&self, current: &'a MbInfo, x: i32, y: i32) -> (Option<&'a MbInfo>, usize) {
        let mb = match (x, y) {
            (0..=3, 0..) => Some(current),
            (..0, 0..) => self.left,
            (..0, _) => self.above_left,
            (0..=3, _) => self.above,
            _ => self.above_right,
        };
        (mb, ((y & 3) * 4 + (x & 3)) as usize)
    }

    /// The vector that the one of the part at (`x`, `y`) with `width` blocks is sent as a
    /// difference to (8.4.1.3), when the vectors of the parts before it are in `current`.
    pub(super) fn predicted(
        &self,
        current: &MbInfo,
        shape: Shape,
        [x, y, width, _]: [usize; 4],
    ) -> Vector {
        // `None` is a macroblock that does not exist, and an intra one has no vector.
        let vector = |x: i32, y: i32| -> Option<Option<Vector>> {
            let (mb, block) = self.block(current, x, y);
            mb.map(|mb| (!mb.is_intra()).then(|| mb.vectors[block]))
        };
        let (left, top, right) = (x as i32, y as i32, (x + width) as i32);
        let a = vector(left - 1, top);
        let b = vector(left, top - 1);
        // Blocks inside the macroblock to the right of this one come later.
        let c = if y == 0 || right < 4 {
            vector(right, top - 1)
        } else {
            None
        };
        let c = c.or_else(|| vector(left - 1, top - 1));
        let direct = match (shape, x, y) {
            (Shape::Rows, _, 0) => b,
            (Shape::Rows, ..) => a,
            (Shape::Columns, 0, _) => a,
            (Shape::Columns, ..) => c,
            _ => None,
        };
        if let Some(Some(vector)) = direct {
            return vector;
        }
        if b.is_none() && c.is_none() {
            if let Some(a) = a {
                return a.unwrap_or_default();
            }
        }
        let [a, b, c] = [a, b, c].map(Option::flatten);
        match (a, b, c) {
            (Some(one), None, None) | (None, Some(one), None) | (None, None, Some(one)) => one,
            _ => {
                let [a, b, c] = [a, b, c].map(Option::unwrap_or_default);
                std::array::from_fn(|t| a[t].max(b[t]).min(a[t].min(b[t]).max(c[t])))
            }
        }
    }

    /// The vector of a skipped macroblock (8.4.1.1).
    pub(super) fn skipped(&self) -> Vector {
        let still = |mb: &MbInfo, block: usize| !mb.is_intra() && mb.vectors[block] == [0; 2];
        match (self.left, self.above) {
            (Some(left), Some(above)) if !still(left, 3) && !still(above, 12) => {
                let none = MbInfo::new(Kind::Skip, 0);
                self.predicted(&none, Shape::Whole, [0, 0, 4, 4])
            }
            _ => [0; 2],
        }
    }

    /// The mode that a 4x4 or 8x8 block at (`x`, `y`) is expected to have (8.3.1.1), when those
    /// before it are in `current`.
    pub(super) fn expected_mode(&self, current: &MbInfo, x: usize, y: usize) -> u8 {
        let mode = |x: i32, y: i32| {
            let (mb, block) = self.block(current, x, y);
            mb.map(|mb| mb.modes[block])
        };
        let (x, y) = (x as i32, y as i32);
        match (mode(x - 1, y), mode(x, y - 1)) {
            (Some(a), Some(b)) => a.min(b),
            _ => super::intra::DC,
        }
    }
}

/// Where the 4x4 blocks are in the order they are sent in: x and y in blocks.
pub(super) const ORDER: [[usize; 2]; 16] = {
    let mut order = [[0; 2]; 16];
    let mut i = 0;
    while i < 16 {
        order[i] = [(i & 1) | (i >> 1 & 2), (i >> 1 & 1) | (i >> 2 & 2)];
        i += 1;
    }
    order
};

/// The quantised coefficients of a macroblock, each block's in scan order.
#[derive(Clone)]
pub(super) struct Levels {
    /// Of Intra_16x16 only.
    pub(super) luma_dc: [i16; 16],
    /// In the order of `ORDER`: 16 for each 4x4 block (the first is not used by Intra_16x16), or 64
    /// for each 8x8 block.
    pub(super) luma: [i16; 256],
    pub(super) chroma_dc: [[i16; 4]; 2],
    /// The first of each is not used.
    pub(super) chroma_ac: [[[i16; 16]; 4]; 2],
}

impl Levels {
    pub(super) const NONE: Levels = Levels {
        luma_dc: [0; 16],
        luma: [0; 256],
        chroma_dc: [[0; 4]; 2],
        chroma_ac: [[[0; 16]; 4]; 2],
    };
}

/// Everything that is sent of a macroblock, but for the samples of `Kind::Pcm`.
#[derive(Clone)]
pub(super) struct Macroblock {
    pub(super) info: MbInfo,
    pub(super) levels: Levels,
}

impl Macroblock {
    /// Works out `MbInfo::differences` from the vectors, and returns them for each part.
    fn differences(&self, around: &Neighbours, shape: Shape) -> ([Vector; 4], MbInfo) {
        let mut info = self.info;
        let mut sent = [[0; 2]; 4];
        for (sent, part) in sent.iter_mut().zip(shape.parts()) {
            let expected = around.predicted(&self.info, shape, *part);
            let vector = self.info.vectors[4 * part[1] + part[0]];
            *sent = std::array::from_fn(|t| vector[t] - expected[t]);
            info.set_difference(*part, sent.map(|d| d.unsigned_abs().min(255) as u8));
        }
        (sent, info)
    }

    /// Fills in what neighbours need to know and only follows from the rest.
    pub(super) fn complete(&mut self, around: &Neighbours) {
        if let Kind::Inter(shape) = self.info.kind {
            self.info = self.differences(around, shape).1;
        }
    }

    /// Writes the macroblock, except I_PCM. `predicted` says whether the frame has vectors.
    pub(super) fn write(&self, out: &mut impl Bins, around: &Neighbours, predicted: bool) {
        let info = &self.info;
        let (left, above) = (around.left, around.above);
        let count = |f: &dyn Fn(&MbInfo) -> bool| {
            usize::from(left.is_some_and(f)) + usize::from(above.is_some_and(f))
        };
        if predicted {
            let skip = info.kind == Kind::Skip;
            out.bin(11 + count(&|mb| mb.kind != Kind::Skip), skip);
            if skip {
                return;
            }
        }
        match info.kind {
            Kind::Skip | Kind::Pcm => {}
            Kind::Inter(shape) => {
                out.bin(14, false);
                let (second, context, third) = match shape {
                    Shape::Whole => (false, 16, false),
                    Shape::Quarters => (false, 16, true),
                    Shape::Columns => (true, 17, false),
                    Shape::Rows => (true, 17, true),
                };
                out.bin(15, second);
                out.bin(context, third);
                if shape == Shape::Quarters {
                    for _ in 0..4 {
                        // Not split further.
                        out.bin(21, true);
                    }
                }
                let (sent, info) = self.differences(around, shape);
                for (difference, part) in sent.iter().zip(shape.parts()) {
                    let (x, y) = (part[0] as i32, part[1] as i32);
                    let of = |x: i32, y: i32| {
                        let (mb, block) = around.block(&info, x, y);
                        mb.map_or([0; 2], |mb| mb.differences[block].map(u32::from))
                    };
                    let (a, b) = (of(x - 1, y), of(x, y - 1));
                    write_mvd(out, 40, a[0] + b[0], difference[0].into());
                    write_mvd(out, 47, a[1] + b[1], difference[1].into());
                }
            }
            Kind::IntraBlocks => {
                write_intra_start(out, count, predicted, false);
                out.bin(399 + count(&|mb| mb.large_transform), info.large_transform);
                let blocks = ORDER
                    .iter()
                    .step_by(if info.large_transform { 4 } else { 1 });
                for &[x, y] in blocks {
                    let expected = around.expected_mode(info, x, y);
                    let mode = info.modes[4 * y + x];
                    out.bin(68, mode == expected);
                    if mode != expected {
                        let rest = mode - u8::from(mode > expected);
                        for bit in 0..3 {
                            out.bin(69, rest >> bit & 1 != 0);
                        }
                    }
                }
            }
            Kind::Intra16(mode) => {
                write_intra_start(out, count, predicted, true);
                // Contexts are shared more in frames with vectors.
                let (base, more) = if predicted { (17, 0) } else { (5, 1) };
                out.bin(base + 1, info.luma_pattern != 0);
                out.bin(base + 2, info.chroma_pattern != 0);
                if info.chroma_pattern != 0 {
                    out.bin(base + 2 + more, info.chroma_pattern == 2);
                }
                out.bin(base + 3 + more, mode >> 1 != 0);
                out.bin(base + 3 + 2 * more, mode & 1 != 0);
            }
        }
        if info.is_intra() {
            let uses = |mb: &MbInfo| mb.is_intra() && mb.chroma_mode != 0;
            out.bin(64 + count(&uses), info.chroma_mode != 0);
            if info.chroma_mode != 0 {
                out.bin(67, info.chroma_mode != 1);
                if info.chroma_mode != 1 {
                    out.bin(67, info.chroma_mode != 2);
                }
            }
        }
        let whole = matches!(info.kind, Kind::Intra16(_));
        if !whole {
            write_pattern(out, around, info);
            if info.luma_pattern != 0 && !info.is_intra() {
                out.bin(399 + count(&|mb| mb.large_transform), info.large_transform);
            }
        }
        if whole || info.luma_pattern != 0 || info.chroma_pattern != 0 {
            // mb_qp_delta: one quantiser for the whole frame.
            out.bin(60, false);
            self.write_residual(out, around);
        }
    }

    fn write_residual(&self, out: &mut impl Bins, around: &Neighbours) {
        let info = &self.info;
        let whole = matches!(info.kind, Kind::Intra16(_));
        // What a macroblock that does not exist counts as.
        let missing = info.is_intra();
        let beside = |x: i32, y: i32, coded: &dyn Fn(&MbInfo, usize) -> bool| {
            [(x - 1, y), (x, y - 1)].map(|(x, y)| {
                let (mb, block) = around.block(info, x, y);
                mb.map_or(missing, |mb| coded(mb, block))
            })
        };
        let dc = |plane: usize| {
            [around.left, around.above].map(|mb| mb.map_or(missing, |mb| mb.dc_coded[plane]))
        };
        if whole {
            write_coded_block_flag(out, LUMA_DC, dc(0), info.dc_coded[0]);
            write_levels(out, LUMA_DC, &self.levels.luma_dc);
        }
        for quarter in (0..4).filter(|q| info.luma_pattern >> q & 1 != 0) {
            if info.large_transform {
                write_levels(out, LUMA_8X8, &self.levels.luma[64 * quarter..][..64]);
                continue;
            }
            for (n, &[x, y]) in ORDER.iter().enumerate().skip(4 * quarter).take(4) {
                let around = beside(x as i32, y as i32, &|mb, block| mb.coded >> block & 1 != 0);
                let coded = info.coded >> (4 * y + x) & 1 != 0;
                let levels = &self.levels.luma[16 * n..][..16];
                let (category, levels) = if whole {
                    (LUMA_AC, &levels[1..])
                } else {
                    (LUMA_4X4, levels)
                };
                write_coded_block_flag(out, category, around, coded);
                if coded {
                    write_levels(out, category, levels);
                }
            }
        }
        if info.chroma_pattern == 0 {
            return;
        }
        for plane in 0..2 {
            let coded = info.dc_coded[1 + plane];
            write_coded_block_flag(out, CHROMA_DC, dc(1 + plane), coded);
            write_levels(out, CHROMA_DC, &self.levels.chroma_dc[plane]);
        }
        if info.chroma_pattern != 2 {
            return;
        }
        for plane in 0..2 {
            for (n, levels) in self.levels.chroma_ac[plane].iter().enumerate() {
                let (x, y) = (n % 2, n / 2);
                let of = |mb: &MbInfo, x: usize, y: usize| {
                    mb.chroma_coded[plane] >> (2 * y + x) & 1 != 0
                };
                let side = |inside: bool, mb: Option<&MbInfo>, x: usize, y: usize| {
                    if inside {
                        of(info, x, y)
                    } else {
                        mb.map_or(missing, |mb| of(mb, x, y))
                    }
                };
                let around = [
                    side(x == 1, around.left, 1 - x, y),
                    side(y == 1, around.above, x, 1 - y),
                ];
                let coded = of(info, x, y);
                write_coded_block_flag(out, CHROMA_AC, around, coded);
                if coded {
                    write_levels(out, CHROMA_AC, &levels[1..]);
                }
            }
        }
    }
}

/// The start of mb_type of an intra macroblock, up to the bin that says I_PCM.
fn write_intra_start(
    out: &mut impl Bins,
    count: impl Fn(&dyn Fn(&MbInfo) -> bool) -> usize,
    predicted: bool,
    whole: bool,
) {
    if predicted {
        out.bin(14, true);
        out.bin(17, whole);
    } else {
        out.bin(3 + count(&|mb| mb.kind != Kind::IntraBlocks), whole);
    }
    if whole {
        // Not I_PCM.
        out.terminate(false);
    }
}

/// Writes the mb_type of I_PCM, after which the samples follow. Not for `Cost`.
pub(super) fn write_pcm_type(out: &mut impl Bins, around: &Neighbours, predicted: bool) {
    let count = |f: &dyn Fn(&MbInfo) -> bool| {
        usize::from(around.left.is_some_and(f)) + usize::from(around.above.is_some_and(f))
    };
    if predicted {
        out.bin(11 + count(&|mb| mb.kind != Kind::Skip), false);
        out.bin(14, true);
        out.bin(17, true);
    } else {
        out.bin(3 + count(&|mb| mb.kind != Kind::IntraBlocks), true);
    }
    out.terminate(true);
}

/// coded_block_pattern.
fn write_pattern(out: &mut impl Bins, around: &Neighbours, info: &MbInfo) {
    for quarter in 0..4i32 {
        let (x, y) = (quarter % 2 * 2, quarter / 2 * 2);
        // Counts those without coefficients. What does not exist counts as having some.
        let empty = |x: i32, y: i32| {
            let (mb, block) = around.block(info, x, y);
            let quarter = block / 8 * 2 + block % 4 / 2;
            usize::from(mb.is_some_and(|mb| mb.luma_pattern >> quarter & 1 == 0))
        };
        let context = 73 + empty(x - 1, y) + 2 * empty(x, y - 1);
        out.bin(context, info.luma_pattern >> quarter & 1 != 0);
    }
    let sides = |least: u8| {
        let has =
            |mb: Option<&MbInfo>| usize::from(mb.is_some_and(|mb| mb.chroma_pattern >= least));
        has(around.left) + 2 * has(around.above)
    };
    out.bin(77 + sides(1), info.chroma_pattern != 0);
    if info.chroma_pattern != 0 {
        out.bin(81 + sides(2), info.chroma_pattern == 2);
    }
}
