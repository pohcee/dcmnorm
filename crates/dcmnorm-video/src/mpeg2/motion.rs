//! Motion vectors (7.6.3) and the predictions made with them (7.6.4 to 7.6.7).

use super::vlc::{dmvector, motion_code, write_motion_code, Syntax};
use crate::bits::{BitReader, BitWriter};

/// A picture's samples in 4:2:0 planes that hold whole macroblocks.
pub(crate) struct Planes {
    /// Samples in a row of luma; a row of chroma has half.
    pub stride: usize,
    /// Y, Cb, Cr.
    pub samples: [Vec<u8>; 3],
}

/// What unknown samples are taken to be, per plane: black.
pub(crate) const BLACK: [u8; 3] = [16, 128, 128];

impl Planes {
    pub(crate) fn black(mb_width: usize, mb_height: usize) -> Self {
        let luma = mb_width * mb_height * 256;
        Planes {
            stride: mb_width * 16,
            samples: [
                vec![BLACK[0]; luma],
                vec![BLACK[1]; luma / 4],
                vec![BLACK[2]; luma / 4],
            ],
        }
    }

    pub(crate) fn stride_of(&self, plane: usize) -> usize {
        self.stride / if plane == 0 { 1 } else { 2 }
    }

    /// The top left `width` x `height` samples of a plane.
    pub(crate) fn cropped(&self, plane: usize, width: usize, height: usize) -> Vec<u8> {
        let rows = self.samples[plane].chunks_exact(self.stride_of(plane));
        let mut cropped = Vec::with_capacity(width * height);
        for row in rows.take(height) {
            cropped.extend_from_slice(&row[..width]);
        }
        cropped
    }
}

/// The lines of a frame that something is about.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lines {
    All,
    /// Every other line: field 0 is the top one, 1 the bottom one.
    Field(usize),
}

impl Lines {
    /// Where the frame has line `y` of these.
    pub(crate) fn in_frame(self, y: usize) -> usize {
        match self {
            Lines::All => y,
            Lines::Field(parity) => 2 * y + parity,
        }
    }

    pub(crate) fn step(self) -> usize {
        match self {
            Lines::All => 1,
            Lines::Field(_) => 2,
        }
    }
}

/// The rows of a macroblock that one motion vector is for.
#[derive(Clone, Copy)]
pub(crate) enum Part {
    Whole,
    /// Every other row, for field prediction in a frame picture.
    Field(usize),
    /// The upper (0) or lower (1) half, for 16x8 motion compensation.
    Half(usize),
}

impl Part {
    /// The first row, the step to the next one and their count, in a block of `size` rows.
    fn rows(self, size: usize) -> (usize, usize, usize) {
        match self {
            Part::Whole => (0, 1, size),
            Part::Field(parity) => (parity, 2, size / 2),
            Part::Half(half) => (half * size / 2, 1, size / 2),
        }
    }
}

/// A motion vector in half samples: horizontal, vertical.
pub(crate) type Vector = [i32; 2];

/// Where a prediction comes from.
pub(crate) struct Source<'a> {
    /// `None` when there is no such picture; it counts as black.
    pub planes: Option<&'a Planes>,
    /// The width and height of the pictures in luma samples, whole macroblocks.
    pub size: [usize; 2],
    pub lines: Lines,
    /// Where the predicted luma samples would be without motion, `y` counted in `lines`.
    pub x: usize,
    pub y: usize,
}

impl Source<'_> {
    /// Whether the luma samples for `part` moved by `vector` are all inside the picture. Where they
    /// are, so are those of chroma.
    pub(crate) fn covers(&self, part: Part, vector: Vector) -> bool {
        let (_, _, rows) = part.rows(16);
        let fits = |at: usize, vector: i32, len: usize, size: usize| {
            let start = usize::try_from(at as i32 + (vector >> 1));
            start.is_ok_and(|start| start + len + (vector & 1) as usize <= size)
        };
        let [width, height] = self.size;
        fits(self.x, vector[0], 16, width)
            && fits(self.y, vector[1], rows, height / self.lines.step())
    }
}

/// The prediction of one macroblock, row by row.
pub(crate) struct Prediction {
    pub luma: [u8; 256],
    pub chroma: [[u8; 64]; 2],
}

impl Prediction {
    pub(crate) fn new() -> Self {
        Prediction {
            luma: [0; 256],
            chroma: [[0; 64]; 2],
        }
    }

    /// Fills `part` from `source` moved by `vector`, or averages that with what is there.
    /// Outside the picture the nearest sample counts.
    pub(crate) fn add(&mut self, source: &Source, part: Part, vector: Vector, average: bool) {
        predict::<16>(source, 0, vector, part.rows(16), &mut self.luma, average);
        // The standard's "/" here: halves are cut towards zero.
        let vector = vector.map(|v| v / 2);
        for (i, samples) in self.chroma.iter_mut().enumerate() {
            predict::<8>(source, i + 1, vector, part.rows(8), samples, average);
        }
    }
}

/// One plane of `Prediction::add`, `W` samples wide.
fn predict<const W: usize>(
    source: &Source,
    plane: usize,
    vector: Vector,
    (first, step, count): (usize, usize, usize),
    out: &mut [u8],
    average: bool,
) {
    let mut put = |row: usize, line: [u8; W]| {
        let start = (first + row * step) * W;
        for (to, from) in out[start..start + W].iter_mut().zip(line) {
            *to = if average { mean(*to, from) } else { from };
        }
    };
    let scale = 16 / W;
    let stride = source.size[0] / scale;
    let height = source.size[1] / scale / source.lines.step();
    // The whole-sample part, rounded down, and what is left of it: 0 or 1.
    let x = (source.x / scale) as i32 + (vector[0] >> 1);
    let y = (source.y / scale) as i32 + (vector[1] >> 1);
    let (half_x, half_y) = ((vector[0] & 1) as usize, (vector[1] & 1) as usize);
    let fits =
        |at: i32, len: usize, size: usize| usize::try_from(at).is_ok_and(|at| at + len <= size);
    let inside = fits(x, W + half_x, stride) && fits(y, count + half_y, height);
    let Some(planes) = source.planes else {
        (0..count).for_each(|row| put(row, [BLACK[plane]; W]));
        return;
    };
    let samples = &planes.samples[plane][..];

    let mut edge = [0u8; 17 * 17];
    let (block, pitch) = if inside {
        let start = source.lines.in_frame(y as usize) * stride + x as usize;
        (&samples[start..], stride * source.lines.step())
    } else {
        let clamp = |at: i32, size: usize| at.clamp(0, size as i32 - 1) as usize;
        for (r, row) in edge.chunks_mut(17).enumerate().take(count + half_y) {
            let line = source.lines.in_frame(clamp(y + r as i32, height)) * stride;
            for (c, to) in row.iter_mut().enumerate().take(W + half_x) {
                *to = samples[line + clamp(x + c as i32, stride)];
            }
        }
        (&edge[..], 17)
    };

    for row in 0..count {
        let a = &block[row * pitch..][..W + half_x];
        let b = &block[(row + half_y) * pitch..][..W + half_x];
        let line = match (half_x, half_y) {
            (0, 0) => std::array::from_fn(|i| a[i]),
            (0, _) => std::array::from_fn(|i| mean(a[i], b[i])),
            (_, 0) => std::array::from_fn(|i| mean(a[i], a[i + 1])),
            _ => std::array::from_fn(|i| {
                let sum = [a[i], a[i + 1], b[i], b[i + 1]].map(u16::from);
                ((sum[0] + sum[1] + sum[2] + sum[3] + 2) >> 2) as u8
            }),
        };
        put(row, line);
    }
}

/// The luma of `Prediction::add` alone, for a whole macroblock.
pub(crate) fn predict_luma(source: &Source, vector: Vector) -> [u8; 256] {
    let mut luma = [0; 256];
    let rows = Part::Whole.rows(16);
    predict::<16>(source, 0, vector, rows, &mut luma, false);
    luma
}

/// The average, halves rounded up.
fn mean(a: u8, b: u8) -> u8 {
    ((u16::from(a) + u16::from(b) + 1) >> 1) as u8
}

/// The motion vector predictors of a slice: `[first, second vector][forward, backward]`.
#[derive(Default)]
pub(crate) struct Predictors([[Vector; 2]; 2]);

impl Predictors {
    pub(crate) fn get(&self, direction: usize) -> Vector {
        self.0[0][direction]
    }

    /// 7.6.3.3: where a macroblock sends one vector, the second predictor follows the first.
    pub(crate) fn copy_first(&mut self, direction: usize) {
        self.0[1][direction] = self.0[0][direction];
    }

    /// Reads a vector (7.6.3.1) and, for dual prime, the small correction sent along with it.
    /// `half_height` is for field vectors in a frame picture: predictors count frame lines.
    pub(crate) fn read(
        &mut self,
        r: &mut BitReader,
        f_code: [u32; 2],
        (nth, direction): (usize, usize),
        half_height: bool,
        dual_prime: bool,
    ) -> Syntax<(Vector, Vector)> {
        let mut vector = [0; 2];
        let mut correction = [0; 2];
        for t in 0..2 {
            let predictor = &mut self.0[nth][direction][t];
            let shift = u32::from(half_height && t == 1);
            vector[t] = read_component(r, f_code[t], *predictor >> shift)?;
            *predictor = vector[t] << shift;
            // The new predictor has the same limits, so field vectors have half the range.
            if !range_of(f_code[t]).contains(predictor) {
                return Err("a motion vector is out of range");
            }
            if dual_prime {
                correction[t] = dmvector(r)?;
            }
        }
        Ok((vector, correction))
    }
}

/// The half samples that vectors of an `f_code` from 1 to 9 can stand for (table 7-8).
fn range_of(f_code: u32) -> std::ops::Range<i32> {
    let half = 8 << f_code;
    -half..half
}

fn read_component(r: &mut BitReader, f_code: u32, prediction: i32) -> Syntax<i32> {
    if !(1..=9).contains(&f_code) {
        return Err("invalid motion vector range");
    }
    let code = motion_code(r)?;
    let r_size = f_code - 1;
    let mut delta = code;
    if r_size > 0 && code != 0 {
        let residual = r.read(r_size).ok_or("the data ends too early")? as i32;
        delta = ((code.abs() - 1) << r_size) + residual + 1;
        if code < 0 {
            delta = -delta;
        }
    }
    let range = range_of(f_code);
    let mut vector = prediction + delta;
    if vector < range.start {
        vector += 32 << r_size;
    }
    if vector >= range.end {
        vector -= 32 << r_size;
    }
    if !range.contains(&vector) {
        return Err("a motion vector is out of range");
    }
    Ok(vector)
}

/// The counterpart of `read_component`. Both `vector` and `prediction` are in the range of `f_code`.
pub(crate) fn write_component(w: &mut BitWriter, f_code: u32, prediction: i32, vector: i32) {
    let r_size = f_code - 1;
    let range = 32 << r_size;
    let mut delta = vector - prediction;
    // A difference that is out of range stands for the same vector after a turn.
    if delta < -range / 2 {
        delta += range;
    } else if delta >= range / 2 {
        delta -= range;
    }
    if delta == 0 {
        return write_motion_code(w, 0);
    }
    let magnitude = delta.abs() - 1;
    write_motion_code(w, delta.signum() * ((magnitude >> r_size) + 1));
    w.put((magnitude & ((1 << r_size) - 1)) as u32, r_size);
}

/// `value // 2`, the division of 4.1: to the nearest integer, and halves away from zero.
fn divided_by_2(value: i32) -> i32 {
    let nearest = value.abs().div_euclid(2) + value.abs().rem_euclid(2);
    value.signum() * nearest
}

/// 7.6.3.6: the dual prime vector from `sent`, which is for the field of the same parity, to the
/// field of the other parity. `distance` is how many fields away that is, and `parity` is that of
/// the predicted field.
pub(crate) fn opposite_parity(
    sent: Vector,
    correction: Vector,
    distance: i32,
    parity: usize,
) -> Vector {
    let scaled = sent.map(|component| divided_by_2(component * distance));
    let shift = if parity == 0 { -1 } else { 1 };
    [scaled[0] + correction[0], scaled[1] + shift + correction[1]]
}

#[cfg(test)]
mod tests {
    use super::super::vlc::tests::Bits;
    use super::*;

    /// 32x32 luma samples, each one different enough from its neighbours.
    fn picture() -> Planes {
        let mut planes = Planes::black(2, 2);
        for plane in 0..3 {
            let stride = planes.stride_of(plane);
            for (i, v) in planes.samples[plane].iter_mut().enumerate() {
                let (x, y) = (i % stride, i / stride);
                *v = (x * 7 + y * 31 + x * y * 3 + plane * 50) as u8;
            }
        }
        planes
    }

    /// Prediction written as the standard's formulas, one sample at a time, with samples outside
    /// the picture taken from its edge.
    fn expected(
        source: &Source,
        plane: usize,
        size: usize,
        part: Part,
        vector: Vector,
    ) -> Vec<(usize, u8)> {
        let planes = source.planes.unwrap();
        let stride = planes.stride_of(plane) as i32;
        let lines = planes.samples[plane].len() as i32 / stride / source.lines.step() as i32;
        let scale = 16 / size;
        let at = |x: i32, y: i32| {
            let y = source.lines.in_frame(y.clamp(0, lines - 1) as usize);
            let i = y * stride as usize + x.clamp(0, stride - 1) as usize;
            u32::from(planes.samples[plane][i])
        };
        let (first, step, count) = part.rows(size);
        let mut out = Vec::new();
        for row in 0..count {
            for column in 0..size {
                let x = (source.x / scale + column) as i32 + vector[0].div_euclid(2);
                let y = (source.y / scale + row) as i32 + vector[1].div_euclid(2);
                let mut used = vec![at(x, y)];
                let (right, down) = (vector[0] % 2 != 0, vector[1] % 2 != 0);
                if right {
                    used.push(at(x + 1, y));
                }
                if down {
                    used.push(at(x, y + 1));
                }
                if right && down {
                    used.push(at(x + 1, y + 1));
                }
                let n = used.len() as u32;
                let value = (used.iter().sum::<u32>() + n / 2) / n;
                out.push(((first + row * step) * size + column, value as u8));
            }
        }
        out
    }

    #[test]
    fn predicts_every_half_sample_inside_and_out() {
        let planes = picture();
        for (lines, part, y) in [
            (Lines::All, Part::Whole, 16),
            (Lines::Field(0), Part::Field(1), 8),
            (Lines::Field(1), Part::Field(0), 0),
            (Lines::Field(1), Part::Whole, 0),
            (Lines::Field(0), Part::Half(1), 8),
        ] {
            for vx in -70..70 {
                for vy in [
                    -70, -33, -32, -31, -17, -16, -15, -3, -2, -1, 0, 1, 2, 3, 15, 16, 70,
                ] {
                    let source = Source {
                        planes: Some(&planes),
                        size: [32, 32],
                        lines,
                        x: 16,
                        y,
                    };
                    let mut p = Prediction::new();
                    p.add(&source, part, [vx, vy], false);
                    let inside = source.covers(part, [vx, vy]);
                    let rows = part.rows(16).2 as i32;
                    let height = 32 / lines.step() as i32;
                    let top = 2 * y as i32 + vy;
                    let fits = (-32..=0).contains(&vx) && top >= 0 && top <= 2 * (height - rows);
                    assert_eq!(inside, fits, "{vx} {vy}");
                    let what = format!("{vx} {vy}");
                    for (i, v) in expected(&source, 0, 16, part, [vx, vy]) {
                        assert_eq!(p.luma[i], v, "{what}");
                    }
                    for plane in [1, 2] {
                        let vector = [vx / 2, vy / 2];
                        for (i, v) in expected(&source, plane, 8, part, vector) {
                            assert_eq!(p.chroma[plane - 1][i], v, "{what}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_second_prediction_is_averaged_in() {
        let planes = picture();
        let source = Source {
            planes: Some(&planes),
            size: [32, 32],
            lines: Lines::All,
            x: 0,
            y: 0,
        };
        let one = |vector| {
            let mut p = Prediction::new();
            p.add(&source, Part::Whole, vector, false);
            p
        };
        let (a, b) = (one([3, 4]), one([6, 1]));
        let mut both = one([3, 4]);
        both.add(&source, Part::Whole, [6, 1], true);
        for i in 0..256 {
            let sum = u32::from(a.luma[i]) + u32::from(b.luma[i]);
            assert_eq!(u32::from(both.luma[i]), sum.div_ceil(2));
        }
        // Without a picture the prediction is black.
        let nothing = Source {
            planes: None,
            ..source
        };
        let mut p = one([0, 0]);
        p.add(&nothing, Part::Whole, [0, 0], false);
        assert!(p.luma.iter().all(|&v| v == 16));
        assert!(p.chroma.iter().flatten().all(|&v| v == 128));
    }

    #[test]
    fn vectors_add_up_and_wrap() {
        // (f_code, predictor, bits, vector); motion codes from table B.10, residuals after them.
        for (f_code, predictor, bits, expected) in [
            (1, 0, "1", 0),
            (1, 5, "010", 6),
            (1, 5, "011", 4),
            // 15 + 1 and -16 - 1 wrap around.
            (1, 15, "010", -16),
            (1, -16, "011", 15),
            // Code 3 with residual 2: (3 - 1) * 4 + 2 + 1.
            (3, 10, "0001 0 10", 21),
            (3, 10, "0001 1 10", -1),
            (3, 60, "0001 0 10", 71 - 128),
        ] {
            let data = Bits::default().put(bits).bytes();
            let read = read_component(&mut BitReader::new(&data), f_code, predictor);
            assert_eq!(read, Ok(expected), "{f_code} {predictor} {bits}");
        }
        // 90 is no predictor that a range of -16..=15 can bring back with one turn.
        let data = Bits::default().put("1").bytes();
        assert!(read_component(&mut BitReader::new(&data), 1, 90).is_err());
        for f_code in [0, 10, 15] {
            assert!(read_component(&mut BitReader::new(&data), f_code, 0).is_err());
        }
    }

    #[test]
    fn written_vectors_are_read_back() {
        for f_code in 1..=5 {
            let half = 16 << (f_code - 1);
            for prediction in [-half, -half / 2 - 1, -1, 0, 1, half / 3, half - 1] {
                for vector in -half..half {
                    let mut w = BitWriter::default();
                    write_component(&mut w, f_code, prediction, vector);
                    let len = w.len();
                    let data = w.finish();
                    let mut r = BitReader::new(&data);
                    let read = read_component(&mut r, f_code, prediction);
                    assert_eq!(read, Ok(vector), "{f_code} {prediction}");
                    assert_eq!(r.bytes_read() as u64, len.div_ceil(8));
                }
            }
        }
    }

    #[test]
    fn field_vectors_in_a_frame_use_half_the_vertical_predictor() {
        let mut predictors = Predictors::default();
        predictors.0[1][0] = [7, -5];
        // No change in either direction; -5 DIV 2 is -3.
        let data = Bits::default().put("1 1").bytes();
        let mut r = BitReader::new(&data);
        let (vector, _) = predictors
            .read(&mut r, [1, 1], (1, 0), true, false)
            .unwrap();
        assert_eq!(vector, [7, -3]);
        assert_eq!(predictors.0[1][0], [7, -6]);
        assert_eq!(predictors.get(0), [0, 0]);

        // 7.6.3.1: the predictor must stay inside -16..=15 too, so the vector inside -8..=7.
        for (before, bits, after) in [
            (12, "1 010", Some(14)),
            (14, "1 010", None),
            (-14, "1 011", Some(-16)),
            (-16, "1 011", None),
        ] {
            let mut predictors = Predictors::default();
            predictors.0[0][0] = [0, before];
            let data = Bits::default().put(bits).bytes();
            let read = predictors.read(&mut BitReader::new(&data), [1, 1], (0, 0), true, false);
            assert_eq!(read.is_ok(), after.is_some(), "{before}");
            if let Some(after) = after {
                assert_eq!(predictors.get(0), [0, after]);
            }
        }
    }

    #[test]
    fn dual_prime_vectors_follow_the_tables() {
        // Tables 7-11 and 7-12. Half of 5 is 3 and half of -5 is -3, rounded away from zero.
        assert_eq!(opposite_parity([5, -5], [0, 0], 1, 0), [3, -4]);
        assert_eq!(opposite_parity([5, -5], [1, -1], 1, 1), [4, -3]);
        assert_eq!(opposite_parity([5, -5], [0, 0], 3, 0), [8, -9]);
        assert_eq!(opposite_parity([4, 6], [-1, 1], 3, 1), [5, 11]);
        assert_eq!(opposite_parity([0, 0], [0, 0], 1, 0), [0, -1]);
        // The examples of 4.1 are 3//2 = 2 and -3//2 = -2.
        for (value, half) in [(3, 2), (-3, -2), (1, 1), (-1, -1), (2, 1), (-2, -1), (0, 0)] {
            assert_eq!(divided_by_2(value), half);
            assert_eq!(opposite_parity([value, 0], [0, 0], 1, 1), [half, 1]);
        }
    }
}
