//! Levels (Annex A): what a decoder must be able to do for a stream.

use crate::Rational;

/// What a level allows (table A-1), in macroblocks and bits.
pub(super) struct Limits {
    level: Level,
    /// Macroblocks a second.
    rate: u64,
    /// Macroblocks of a frame.
    frame: u64,
    /// Of all frames that are kept for prediction.
    kept: u64,
    /// In units of 1250 bits a second and of 1250 bits, for High profile's video data.
    bit_rate: u64,
    buffer: u64,
    /// The smallest factor by which a frame must be compressed.
    ratio: u64,
}

/// A level of H.264, as ten times its number: 41 is level 4.1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Level(pub(super) u8);

impl Level {
    pub const L4_0: Level = Level(40);
    pub const L4_1: Level = Level(41);
    pub const L4_2: Level = Level(42);
    /// The highest there is.
    pub const L6_2: Level = Level(62);

    /// The level with this `level_idc`, if it exists. (Level 1b is not known here.)
    pub fn from_idc(idc: u8) -> Option<Level> {
        let mut levels = LEVELS.iter().map(|l| l.level);
        levels.find(|l| l.idc() == idc)
    }

    /// `level_idc`: ten times the number.
    pub fn idc(self) -> u8 {
        self.0
    }
}

impl std::fmt::Display for Level {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.0 / 10, self.0 % 10)
    }
}

#[rustfmt::skip]
const LEVELS: [Limits; 19] = [
    limits(10,      1_485,      99,     396,      64,     175, 2),
    limits(11,      3_000,     396,     900,     192,     500, 2),
    limits(12,      6_000,     396,   2_376,     384,   1_000, 2),
    limits(13,     11_880,     396,   2_376,     768,   2_000, 2),
    limits(20,     11_880,     396,   2_376,   2_000,   2_000, 2),
    limits(21,     19_800,     792,   4_752,   4_000,   4_000, 2),
    limits(22,     20_250,   1_620,   8_100,   4_000,   4_000, 2),
    limits(30,     40_500,   1_620,   8_100,  10_000,  10_000, 2),
    limits(31,    108_000,   3_600,  18_000,  14_000,  14_000, 4),
    limits(32,    216_000,   5_120,  20_480,  20_000,  20_000, 4),
    limits(40,    245_760,   8_192,  32_768,  20_000,  25_000, 4),
    limits(41,    245_760,   8_192,  32_768,  50_000,  62_500, 2),
    limits(42,    522_240,   8_704,  34_816,  50_000,  62_500, 2),
    limits(50,    589_824,  22_080, 110_400, 135_000, 135_000, 2),
    limits(51,    983_040,  36_864, 184_320, 240_000, 240_000, 2),
    limits(52,  2_073_600,  36_864, 184_320, 240_000, 240_000, 2),
    limits(60,  4_177_920, 139_264, 696_320, 240_000, 240_000, 2),
    limits(61,  8_355_840, 139_264, 696_320, 480_000, 480_000, 2),
    limits(62, 16_711_680, 139_264, 696_320, 800_000, 800_000, 2),
];

const fn limits(
    level: u8,
    rate: u64,
    frame: u64,
    kept: u64,
    bit_rate: u64,
    buffer: u64,
    ratio: u64,
) -> Limits {
    Limits {
        level: Level(level),
        rate,
        frame,
        kept,
        bit_rate,
        buffer,
        ratio,
    }
}

/// The size of a stream's frames and how fast they come.
#[derive(Clone, Copy)]
pub(super) struct Format {
    pub(super) mb_width: u32,
    pub(super) mb_height: u32,
    pub(super) rate: Rational,
    /// How many frames are kept for prediction.
    pub(super) references: u32,
}

impl Format {
    /// Whether a decoder of this level handles the frames, whatever their number of bits.
    fn fits(&self, limits: &Limits) -> bool {
        let [width, height, num, den, references] = [
            self.mb_width,
            self.mb_height,
            self.rate.num,
            self.rate.den,
            self.references,
        ]
        .map(u64::from);
        let size = width * height;
        size <= limits.frame
            && width * width <= 8 * limits.frame
            && height * height <= 8 * limits.frame
            && size * references <= limits.kept
            && size * num <= limits.rate * den
    }

    /// The level for frames that are small enough in bits for any.
    pub(super) fn lowest(&self) -> Option<Level> {
        let mut levels = LEVELS.iter();
        levels.find(|l| self.fits(l)).map(|l| l.level)
    }

    /// The level that a whole stream needs whose frames have `sizes` bytes.
    pub(super) fn level(&self, sizes: &[usize]) -> Option<Level> {
        let all_fit = |limits: &&Limits| {
            let mut buffer = Buffer::new(self, limits, limits.buffer);
            sizes.iter().all(|&size| buffer.take(size))
        };
        let mut levels = LEVELS.iter().filter(|l| self.fits(l));
        levels.find(all_fit).map(|l| l.level)
    }
}

/// The standard's model of a decoder's buffer (Annex C): it fills at the level's bit rate until it
/// is full, and each frame is taken out at once.
pub(super) struct Buffer {
    /// In bits times the numerator of the frame rate, to have whole numbers.
    filled: i128,
    size: i128,
    per_frame: i128,
    scale: i128,
    /// The most bytes of one frame, times that numerator.
    largest: i128,
}

impl Buffer {
    /// `filled`, in the units of `Limits::buffer`, is what is there at first.
    fn new(format: &Format, limits: &Limits, filled: u64) -> Self {
        let [scale, den] = [format.rate.num, format.rate.den].map(i128::from);
        Buffer {
            filled: i128::from(filled) * 1250 * scale,
            size: i128::from(limits.buffer) * 1250 * scale,
            per_frame: i128::from(limits.bit_rate) * 1250 * den,
            scale,
            largest: 384 * i128::from(limits.rate) * den / i128::from(limits.ratio),
        }
    }

    /// Takes out a frame. False if it is too large or not there in time.
    pub(super) fn take(&mut self, bytes: usize) -> bool {
        let bytes = bytes as i128 * self.scale;
        self.filled -= 8 * bytes;
        let in_time = self.filled >= 0;
        self.filled = self.size.min(self.filled + self.per_frame);
        in_time && bytes <= self.largest
    }
}

/// Watches that a segment is fine in a stream of some level, whatever the segments around it are
/// like: if three quarters of the buffer are there when it starts, they are there again when it
/// ends. Three quarters leave room for a large keyframe.
pub(super) struct Budget {
    buffer: Buffer,
    /// What must be there in the end.
    reserve: i128,
    /// Frames still to come, and those that were taken.
    left: usize,
    taken: usize,
    /// What was used so far, and what can be used in all.
    used: i128,
    total: i128,
}

impl Budget {
    /// The first segment of a video finds a full buffer, and the last one may leave it empty.
    /// `None` for a level that does not exist.
    pub(super) fn new(
        format: &Format,
        level: Level,
        frames: usize,
        (first, last): (bool, bool),
    ) -> Option<Self> {
        let limits = LEVELS.iter().find(|l| l.level == level)?;
        let filled = |quarters| Buffer::new(format, limits, limits.buffer / 4 * quarters);
        let buffer = filled(if first { 4 } else { 3 });
        let reserve = if last { 0 } else { filled(3).filled };
        // What comes after the last frame is of use only to those that follow.
        let refills = frames as i128 - i128::from(last);
        Some(Budget {
            total: buffer.filled + buffer.per_frame * refills - reserve,
            reserve,
            buffer,
            left: frames,
            taken: 0,
            used: 0,
        })
    }

    /// Takes the next frame. Once it is clear that the segment is too large, the error is a guess of
    /// how much coarser its quantiser has to be, at least 1.
    pub(super) fn take(&mut self, bytes: usize) -> Result<(), i32> {
        let before = self.buffer.filled;
        let bits = 8 * bytes as i128 * self.buffer.scale;
        self.left = self.left.saturating_sub(1);
        self.taken += 1;
        self.used += bits;
        let coming = self.buffer.per_frame * self.left as i128;
        if !self.buffer.take(bytes) {
            // This frame alone is too large, or all so far, whichever is worse.
            let alone = steps(bits, 8 * self.buffer.largest);
            let there = self.used - bits + before;
            return Err(1 + alone.max(steps(self.used, there)));
        }
        if self.buffer.filled + coming < self.reserve {
            let frames = (self.taken + self.left) as i128;
            return Err(1 + steps(self.used * frames / self.taken as i128, self.total));
        }
        Ok(())
    }

    /// After the last frame: by how much the quantiser could have been finer, a guess too.
    pub(super) fn room(&self) -> i32 {
        steps(self.total, self.used)
    }
}

/// By how many steps of the quantiser `less` bits become `more`, rounded down: six for twice as
/// many. 0 if they are not less.
fn steps(more: i128, less: i128) -> i32 {
    // Powers of the sixth root of 2, times 1024.
    const ROOTS: [i128; 6] = [1024, 1149, 1290, 1448, 1625, 1825];
    let enough = |n: i32| (less.max(1) * ROOTS[n as usize % 6]) << (n / 6) <= more * 1024;
    (1..=51).take_while(|&n| enough(n)).last().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn format(width: u32, height: u32, num: u32, den: u32) -> Format {
        Format {
            mb_width: width.div_ceil(16),
            mb_height: height.div_ceil(16),
            rate: Rational { num, den },
            references: 1,
        }
    }

    #[test]
    fn size_and_rate_set_the_lowest_level() {
        for (width, height, num, den, level) in [
            (176, 144, 15, 1, 10),
            (352, 288, 30, 1, 13),
            (720, 576, 25, 1, 30),
            (1024, 768, 30, 1, 31),
            (1280, 720, 30, 1, 31),
            (1280, 720, 60, 1, 32),
            (1920, 1080, 30, 1, 40),
            (1920, 1080, 60000, 1001, 42),
            (3840, 2160, 30, 1, 51),
            (3840, 2160, 60, 1, 52),
            // Too wide for level 4.2, although it has no more macroblocks than that allows.
            (4224, 16, 1, 1, 50),
        ] {
            let found = format(width, height, num, den).lowest().map(Level::idc);
            assert_eq!(found, Some(level), "{width}x{height} at {num}/{den}");
        }
        assert_eq!(format(16384, 8192, 25, 1).lowest(), None);
    }

    #[test]
    fn bits_raise_the_level() {
        let format = format(1920, 1080, 30, 1);
        let level = |size| format.level(&[size; 3000]).map(Level::idc);
        // Level 4 has 25 Mbit/s and level 4.1 62.5 Mbit/s in High profile. The full buffer at the
        // start hides a small excess for some seconds, so the stream has to be long.
        assert_eq!(level(25_000_000 / 8 / 30), Some(40));
        assert_eq!(level(26_000_000 / 8 / 30), Some(41));
        assert_eq!(level(64_000_000 / 8 / 30), Some(50));
        // One large frame comes out of the buffer.
        let mut sizes = [100_000; 300];
        sizes[9] = 700_000;
        assert_eq!(format.level(&sizes).map(Level::idc), Some(40));
        // Level 4 wants frames compressed four times at least.
        sizes[9] = 800_000;
        assert_eq!(format.level(&sizes).map(Level::idc), Some(41));
    }

    #[test]
    fn segments_must_leave_what_they_found() {
        let format = format(1920, 1080, 30, 1);
        let fits = |sizes: &[usize], ends| {
            let mut budget = Budget::new(&format, Level::L4_1, sizes.len(), ends).unwrap();
            sizes.iter().all(|&size| budget.take(size).is_ok())
        };
        let even = 62_500_000 / 8 / 30;
        assert!(fits(&[even; 30], (false, false)));
        assert!(!fits(&[even + 100; 30], (false, false)));
        // The first may use a quarter of the buffer more, and the last three quarters.
        let quarter = 62_500 * 1250 / 4 / 8 / 30;
        for (ends, quarters) in [((true, false), 1), ((false, true), 3), ((true, true), 4)] {
            // Nothing refills the buffer in time after the last frame.
            let size = even + quarters * quarter - if ends.1 { even / 30 } else { 0 };
            assert!(fits(&[size - 100; 30], ends), "{ends:?}");
            assert!(!fits(&[size + 100; 30], ends), "{ends:?}");
        }
    }

    #[test]
    fn the_quantiser_is_guessed_from_the_bits() {
        for (more, less, expected) in [
            (10, 10, 0),
            (9, 10, 0),
            (20, 10, 6),
            (19, 10, 5),
            (1 << 60, 1, 51),
            (5, 0, 13),
        ] {
            assert_eq!(steps(more, less), expected, "{more} {less}");
        }
        let format = format(1920, 1080, 30, 1);
        let new = || Budget::new(&format, Level::L4_1, 30, (false, false)).unwrap();
        // Twice as much as there is room for, and half of it.
        let even = 62_500_000 / 8 / 30;
        let mut budget = new();
        assert_eq!((0..30).find_map(|_| budget.take(2 * even).err()), Some(6));
        let mut budget = new();
        assert!((0..30).all(|_| budget.take(even / 2).is_ok()));
        assert_eq!(budget.room(), 6);
    }
}
