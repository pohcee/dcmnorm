//! Writes HEVC streams header by header, and the blocks of small pictures.

pub const TRAIL_N: u8 = 0;
pub const TRAIL_R: u8 = 1;
pub const RADL_N: u8 = 6;
pub const RASL_N: u8 = 8;
pub const BLA: u8 = 16;
pub const IDR: u8 = 19;
pub const CRA: u8 = 21;

#[derive(Default)]
pub struct Bits(Vec<bool>);

impl Bits {
    pub fn u(&mut self, count: u32, value: u64) -> &mut Self {
        self.0.extend((0..count).rev().map(|i| value >> i & 1 == 1));
        self
    }

    pub fn ue(&mut self, value: u32) -> &mut Self {
        let coded = u64::from(value) + 1;
        let length = 64 - coded.leading_zeros();
        self.u(2 * length - 1, coded)
    }

    /// The NAL unit of the bits and their end marker, with `rest` behind that.
    pub fn nal(&mut self, kind: u8, temporal_id: u8, rest: &[u8]) -> Vec<u8> {
        self.u(1, 1);
        let bytes = self.0.chunks(8).map(|bits| {
            let bits = bits.iter().enumerate();
            bits.fold(0u8, |byte, (i, &bit)| byte | u8::from(bit) << (7 - i))
        });
        let mut nal = vec![0, 0, 1, kind << 1, temporal_id + 1];
        let mut zeros = 0;
        for byte in bytes.chain(rest.iter().copied()) {
            if zeros >= 2 && byte <= 3 {
                nal.push(3);
                zeros = 0;
            }
            zeros = if byte == 0 { zeros + 1 } else { 0 };
            nal.push(byte);
        }
        nal
    }
}

#[derive(Clone, Copy)]
pub struct Sps {
    pub id: u32,
    /// Coded size.
    pub size: (u32, u32),
    /// Cut off at the right and at the bottom, in chroma samples.
    pub crop: (u32, u32),
    pub chroma: u32,
    pub depths: (u32, u32),
    pub sub_layers: u8,
    pub reorder: u32,
    pub vui: Option<Vui>,
    /// Blocks may hold their samples as they are. [`Slice::with`] needs it for flat ones.
    pub raw: bool,
    /// Slices may have a [`Slice::long_term`] reference.
    pub long_term: bool,
    /// There are scaling lists. All coefficients of the first one are this.
    pub scaling: Option<u8>,
}

/// Full range, matrix, fields and the clock tick.
pub type Vui = (bool, u8, bool, Option<(u32, u32)>);

/// With 4 bits of order count and blocks of 16, so 4 x 6 of them.
pub const SPS: Sps = Sps {
    id: 0,
    size: (64, 96),
    crop: (0, 0),
    chroma: 1,
    depths: (8, 8),
    sub_layers: 1,
    reorder: 2,
    vui: None,
    raw: false,
    long_term: false,
    scaling: None,
};

pub fn profile(w: &mut Bits, sub_layers: u8) {
    w.u(8, 1).u(32, 0x6000_0000).u(4, 0b1001).u(44, 0).u(8, 93);
    if sub_layers > 1 {
        w.u(16, 0);
    }
}

impl Sps {
    pub fn nal(&self) -> Vec<u8> {
        let mut w = Bits::default();
        w.u(4, 0).u(3, u64::from(self.sub_layers) - 1).u(1, 1);
        profile(&mut w, self.sub_layers);
        w.ue(self.id).ue(self.chroma);
        if self.chroma == 3 {
            w.u(1, 0);
        }
        w.ue(self.size.0).ue(self.size.1);
        w.u(1, 1).ue(0).ue(self.crop.0).ue(0).ue(self.crop.1);
        w.ue(self.depths.0 - 8).ue(self.depths.1 - 8).ue(0);
        w.u(1, 0).ue(5).ue(self.reorder).ue(0);
        w.ue(0).ue(1).ue(0).ue(2).ue(0).ue(0);
        w.u(1, self.scaling.is_some().into());
        if let Some(coefficient) = self.scaling {
            w.u(1, 1).u(1, 1);
            // The first difference is to 8. se(v) of a negative number has an even code.
            w.ue(if coefficient > 8 {
                2 * (u32::from(coefficient) - 8) - 1
            } else {
                2 * (8 - u32::from(coefficient))
            });
            (1..16).for_each(|_| _ = w.ue(0));
            (1..20).for_each(|_| _ = w.u(1, 0).ue(0));
        }
        w.u(2, 0).u(1, self.raw.into());
        if self.raw {
            // 8 bits, in blocks of 16, and the loop filters leave them as they are.
            w.u(4, 7).u(4, 7).ue(1).ue(0).u(1, 1);
        }
        w.ue(0).u(1, self.long_term.into());
        if self.long_term {
            w.ue(0);
        }
        w.u(2, 0);
        w.u(1, u64::from(self.vui.is_some()));
        if let Some((full_range, matrix, fields, timing)) = self.vui {
            w.u(2, 0).u(1, 1).u(3, 5).u(1, full_range.into());
            w.u(1, 1).u(16, 0x0202).u(8, matrix.into());
            w.u(2, 0).u(1, fields.into()).u(2, 0);
            w.u(1, timing.is_some().into());
            if let Some((ticks, per_second)) = timing {
                w.u(32, ticks.into()).u(32, per_second.into()).u(2, 0);
            }
            w.u(1, 0);
        }
        w.u(1, 0).nal(33, 0, &[])
    }
}

/// Dependent slice segments are allowed, and pictures that aren't shown.
pub fn pps(id: u32, sps: u32) -> Vec<u8> {
    pps_with(id, sps, false)
}

/// For slices with `tiles`: the picture has two of them, one above the other.
pub fn pps_with_tiles() -> Vec<u8> {
    pps_with(0, 0, true)
}

fn pps_with(id: u32, sps: u32, tiles: bool) -> Vec<u8> {
    let mut w = Bits::default();
    w.ue(id).ue(sps).u(1, 1).u(1, 1).u(5, 0).ue(0).ue(0).ue(0);
    w.u(3, 0).ue(0).ue(0).u(4, 0).u(1, tiles.into()).u(1, 0);
    if tiles {
        w.ue(0).ue(1).u(1, 1).u(1, 0);
    }
    w.u(4, 0).ue(0).u(2, 0);
    w.nal(34, 0, &[])
}

/// A video parameter set with the clock tick.
pub fn vps(ticks: u32, per_second: u32) -> Vec<u8> {
    let mut w = Bits::default();
    w.u(4, 0).u(2, 3).u(6, 0).u(3, 0).u(1, 1).u(16, 0xFFFF);
    profile(&mut w, 1);
    w.u(1, 1).ue(5).ue(2).ue(0).u(6, 0).ue(0);
    w.u(1, 1).u(32, ticks.into()).u(32, per_second.into());
    w.u(1, 0).ue(0).u(1, 0);
    w.nal(32, 0, &[])
}

/// A slice segment.
#[derive(Clone, Copy)]
pub struct Slice {
    pub kind: u8,
    pub temporal_id: u8,
    pub poc: i32,
    /// How far the pictures are that it predicts from: earlier ones from the nearest on, then later
    /// ones likewise. A keyframe only keeps them for the pictures behind it.
    pub references: &'static [i32],
    pub address: u32,
    /// The first of its picture.
    pub first: bool,
    pub dependent: bool,
    pub pps: u32,
    pub shown: bool,
    /// no_output_of_prior_pics_flag
    pub discards: bool,
    /// How many of `references` it may predict from.
    pub active: u32,
    /// For [`pps_with_tiles`]. No slice has more than one.
    pub tiles: bool,
    /// Only for an [`Sps::long_term`]: it keeps one picture this many cycles of the order count back.
    pub long_term: Option<u32>,
    /// It may also predict from that one, which comes behind `references`.
    pub uses_long_term: bool,
}

pub fn slice(kind: u8, poc: i32, references: &'static [i32]) -> Slice {
    Slice {
        kind,
        temporal_id: 0,
        poc,
        references,
        address: 0,
        first: true,
        dependent: false,
        pps: 0,
        shown: true,
        discards: false,
        active: 1,
        tiles: false,
        long_term: None,
        uses_long_term: false,
    }
}

pub fn idr() -> Slice {
    slice(IDR, 0, &[])
}

/// A picture that others predict from.
pub fn p(poc: i32, references: &'static [i32]) -> Slice {
    slice(TRAIL_R, poc, references)
}

/// One that no other predicts from.
pub fn b(poc: i32, references: &'static [i32]) -> Slice {
    slice(TRAIL_N, poc, references)
}

impl Slice {
    pub fn at(self, address: u32) -> Slice {
        Slice {
            address,
            first: address == 0,
            ..self
        }
    }

    /// The slice with its header, and data that means nothing.
    pub fn nal(&self) -> Vec<u8> {
        self.header().nal(self.kind, self.temporal_id, &[0xA5; 6])
    }

    fn header(&self) -> Bits {
        let mut w = Bits::default();
        w.u(1, self.first.into());
        if self.kind >= 16 {
            w.u(1, self.discards.into());
        }
        w.ue(self.pps);
        if !self.first {
            w.u(1, self.dependent.into()).u(5, self.address.into());
        }
        if !self.dependent {
            let predicts = self.kind < 16 && !self.references.is_empty();
            w.ue(if predicts { 1 } else { 2 });
            w.u(1, self.shown.into());
            if !matches!(self.kind, 19 | 20) {
                w.u(4, self.poc.rem_euclid(16) as u64).u(1, 0);
                let (before, after): (Vec<i32>, Vec<i32>) =
                    self.references.iter().partition(|&&d| d < 0);
                w.ue(before.len() as u32).ue(after.len() as u32);
                for list in [before, after] {
                    let mut last = 0;
                    for delta in list {
                        w.ue((delta - last).unsigned_abs() - 1)
                            .u(1, predicts.into());
                        last = delta;
                    }
                }
                if let Some(cycles) = self.long_term {
                    w.ue(1).u(4, 0).u(1, self.uses_long_term.into());
                    w.u(1, 1).ue(cycles);
                }
            }
            if predicts {
                w.u(1, 1).ue(self.active - 1).ue(0);
            }
            w.ue(0);
        }
        if self.tiles {
            w.ue(0);
        }
        w
    }

    /// The slice with a row of blocks. Their size is 16x16, and the picture's height must be, too.
    pub fn with(&self, blocks: &[Block]) -> Vec<u8> {
        let predicts = self.kind < 16 && !self.references.is_empty();
        let data = slice_data(predicts, blocks);
        self.header().nal(self.kind, self.temporal_id, &data)
    }

    /// With a header that can't be read, as its parameter set isn't there.
    pub fn unreadable(self) -> Vec<u8> {
        Slice { pps: 9, ..self }.nal()
    }
}

pub fn stream(sps: &Sps, slices: &[Slice]) -> Vec<u8> {
    let slices = slices.iter().flat_map(Slice::nal);
    [sps.nal(), pps(0, sps.id)]
        .concat()
        .into_iter()
        .chain(slices)
        .collect()
}

pub const END_OF_SEQUENCE: [u8; 5] = [0, 0, 1, 36 << 1, 1];
pub const END_OF_STREAM: [u8; 5] = [0, 0, 1, 37 << 1, 1];

// ---- Blocks -------------------------------------------------------------------------------------

/// What a block of 16x16 holds.
#[derive(Clone, Copy)]
pub enum Block {
    /// All samples of the three planes have this value.
    Flat(u8),
    /// A copy from the picture at this place among the slice's references. Only the first block of
    /// a slice: others have the one before as their first choice.
    Copy(u32),
    /// The same for the first 8x8 of it. The rest isn't there, so that it is the last one.
    Unfinished(u32),
    /// A copy from the slice's only reference, this many quarters of a sample to the right and down.
    /// Only the first block of a slice.
    Moved(i32, i32),
}

/// rangeTabLps (table 9-52) and transIdxLps (table 9-53).
#[rustfmt::skip]
const RANGE_LPS: [[u32; 4]; 64] = [
    [128, 176, 208, 240], [128, 167, 197, 227], [128, 158, 187, 216], [123, 150, 178, 205], [116, 142, 169, 195], [111, 135, 160, 185],
    [105, 128, 152, 175], [100, 122, 144, 166], [95, 116, 137, 158], [90, 110, 130, 150], [85, 104, 123, 142], [81, 99, 117, 135],
    [77, 94, 111, 128], [73, 89, 105, 122], [69, 85, 100, 116], [66, 80, 95, 110], [62, 76, 90, 104], [59, 72, 86, 99],
    [56, 69, 81, 94], [53, 65, 77, 89], [51, 62, 73, 85], [48, 59, 69, 80], [46, 56, 66, 76], [43, 53, 63, 72],
    [41, 50, 59, 69], [39, 48, 56, 65], [37, 45, 54, 62], [35, 43, 51, 59], [33, 41, 48, 56], [32, 39, 46, 53],
    [30, 37, 43, 50], [29, 35, 41, 48], [27, 33, 39, 45], [26, 31, 37, 43], [24, 30, 35, 41], [23, 28, 33, 39],
    [22, 27, 32, 37], [21, 26, 30, 35], [20, 24, 29, 33], [19, 23, 27, 31], [18, 22, 26, 30], [17, 21, 25, 28],
    [16, 20, 23, 27], [15, 19, 22, 25], [14, 18, 21, 24], [14, 17, 20, 23], [13, 16, 19, 22], [12, 15, 18, 21],
    [12, 14, 17, 20], [11, 14, 16, 19], [11, 13, 15, 18], [10, 12, 15, 17], [10, 12, 14, 16], [9, 11, 13, 15],
    [9, 11, 12, 14], [8, 10, 12, 14], [8, 9, 11, 13], [7, 9, 11, 12], [7, 9, 10, 12], [7, 8, 10, 11],
    [6, 8, 9, 11], [6, 7, 9, 10], [6, 7, 8, 9], [2, 2, 2, 2],
];
#[rustfmt::skip]
const NEXT_LPS: [u32; 64] = [
    0, 0, 1, 2, 2, 4, 4, 5, 6, 7, 8, 9, 9, 11, 11, 12, 13, 13, 15, 15, 16, 16, 18, 18, 19, 19, 21, 21, 22, 22, 23, 24,
    24, 25, 26, 26, 27, 27, 28, 29, 29, 30, 30, 30, 31, 32, 32, 33, 33, 33, 34, 34, 35, 35, 35, 36, 36, 36, 37, 37, 37, 38, 38, 63,
];

/// A context: its state and its more probable value.
struct Context(u32, bool);

impl Context {
    /// 9.3.2.2, for a QP of 26.
    fn new(init: i32) -> Context {
        let (slope, offset) = ((init >> 4) * 5 - 45, ((init & 15) << 3) - 16);
        let state = (((slope * 26) >> 4) + offset).clamp(1, 126);
        match state {
            64.. => Context(state as u32 - 64, true),
            _ => Context(63 - state as u32, false),
        }
    }
}

/// The encoder of 9.3.4.x.
#[derive(Default)]
struct Arithmetic {
    bits: Bits,
    low: u32,
    range: u32,
    outstanding: u32,
    started: bool,
}

impl Arithmetic {
    fn start(&mut self) {
        (self.low, self.range, self.outstanding, self.started) = (0, 510, 0, false);
    }

    fn put(&mut self, bit: bool) {
        if std::mem::replace(&mut self.started, true) {
            self.bits.u(1, bit.into());
        }
        for _ in 0..std::mem::take(&mut self.outstanding) {
            self.bits.u(1, (!bit).into());
        }
    }

    fn renormalise(&mut self) {
        while self.range < 256 {
            match self.low {
                0..256 => self.put(false),
                512.. => {
                    self.low -= 512;
                    self.put(true);
                }
                _ => {
                    self.low -= 256;
                    self.outstanding += 1;
                }
            }
            self.range <<= 1;
            self.low <<= 1;
        }
    }

    fn bin(&mut self, context: &mut Context, value: bool) {
        let lps = RANGE_LPS[context.0 as usize][(self.range >> 6 & 3) as usize];
        self.range -= lps;
        if value == context.1 {
            context.0 = (context.0 + 1).min(62);
        } else {
            self.low += self.range;
            self.range = lps;
            if context.0 == 0 {
                context.1 = !context.1;
            }
            context.0 = NEXT_LPS[context.0 as usize];
        }
        self.renormalise();
    }

    fn bypass(&mut self, value: bool) {
        self.low = 2 * self.low + if value { self.range } else { 0 };
        match self.low {
            0..512 => self.put(false),
            1024.. => {
                self.low -= 1024;
                self.put(true);
            }
            _ => {
                self.low -= 512;
                self.outstanding += 1;
            }
        }
    }

    /// The code of order `k` (9.3.3.3).
    fn exp_golomb(&mut self, mut k: u32, mut value: u32) {
        while value >= 1 << k {
            self.bypass(true);
            value -= 1 << k;
            k += 1;
        }
        self.bypass(false);
        (0..k).rev().for_each(|i| self.bypass(value >> i & 1 == 1));
    }

    /// A value that ends the arithmetic code if it is `true`. The last bit is the stop bit then.
    fn terminate(&mut self, value: bool) {
        self.range -= 2;
        if value {
            self.low += self.range;
            self.range = 2;
            self.renormalise();
            self.put(self.low >> 9 & 1 == 1);
            self.bits.u(2, (self.low >> 7 & 3 | 1).into());
            self.align();
        } else {
            self.renormalise();
        }
    }

    fn align(&mut self) {
        let rest = self.bits.0.len().next_multiple_of(8);
        self.bits.0.resize(rest, false);
    }
}

fn slice_data(predicts: bool, blocks: &[Block]) -> Vec<u8> {
    // split_cu_flag, cu_skip_flag by whether the block before is skipped, pred_mode_flag, merge_idx.
    let mut split = Context::new(if predicts { 107 } else { 139 });
    let mut skip = [197, 185].map(Context::new);
    let mut mode = Context::new(149);
    let mut merge = Context::new(122);
    // part_mode, merge_flag, abs_mvd_greater0_flag, abs_mvd_greater1_flag, mvp_l0_flag, rqt_root_cbf.
    let mut moved = [154, 110, 140, 198, 168, 79].map(Context::new);
    let mut w = Arithmetic::default();
    w.start();
    let mut skipped = false;
    for (n, block) in blocks.iter().enumerate() {
        w.bin(&mut split, matches!(block, Block::Unfinished(_)));
        let copies = matches!(block, Block::Copy(_) | Block::Unfinished(_));
        if predicts {
            w.bin(&mut skip[usize::from(skipped)], copies);
        }
        skipped = copies;
        match *block {
            Block::Flat(value) => {
                if predicts {
                    w.bin(&mut mode, true);
                }
                w.terminate(true);
                (0..16 * 16 * 3 / 2).for_each(|_| _ = w.bits.u(8, value.into()));
                w.start();
            }
            Block::Moved(x, y) => {
                assert!(predicts && n == 0);
                let [part, merges, greater0, greater1, choice, residual] = &mut moved;
                w.bin(&mut mode, false);
                w.bin(part, true);
                w.bin(merges, false);
                // mvd_coding( ). Without neighbours the difference is the vector itself.
                for d in [x, y] {
                    w.bin(greater0, d != 0);
                }
                for d in [x, y].into_iter().filter(|&d| d != 0) {
                    w.bin(greater1, d.abs() > 1);
                }
                for d in [x, y].into_iter().filter(|&d| d != 0) {
                    if d.abs() > 1 {
                        w.exp_golomb(1, d.unsigned_abs() - 2);
                    }
                    w.bypass(d < 0);
                }
                w.bin(choice, false);
                w.bin(residual, false);
            }
            Block::Copy(place) | Block::Unfinished(place) => {
                assert!(predicts);
                w.bin(&mut merge, place > 0);
                if place > 0 {
                    (1..place).for_each(|_| w.bypass(true));
                    if place < 4 {
                        w.bypass(false);
                    }
                }
            }
        }
        w.terminate(n + 1 == blocks.len());
    }
    let bits = w.bits.0.chunks(8);
    bits.map(|bits| bits.iter().fold(0, |byte, &bit| byte << 1 | u8::from(bit)))
        .collect()
}

/// `stream` without the NAL units for which `gone` holds. It gets the type of each, and its number.
pub fn without(stream: &[u8], mut gone: impl FnMut(u8, usize) -> bool) -> Vec<u8> {
    let codes = stream.windows(3).enumerate();
    let mut starts: Vec<usize> = codes
        .filter(|(_, w)| *w == [0, 0, 1])
        .map(|(at, _)| at)
        .collect();
    starts.push(stream.len());
    let units = starts.windows(2).map(|w| &stream[w[0]..w[1]]).enumerate();
    let kept = units.filter(|(n, nal)| !gone(nal[3] >> 1 & 0x3f, *n));
    kept.flat_map(|(_, nal)| nal).copied().collect()
}
