//! A volume in a file of another program (NIfTI or NRRD), and where the pixels of DICOM images lie in it:
//! for a mask ([`super::segmentation`]) and for a map of values ([`super::parametric_map_volume`]).

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use dcmnorm_dictionary::tags;
use flate2::read::MultiGzDecoder;

use super::placed_frames::{dot, halves, number_of, FrameLayout};
use super::placed_frames_write::{frame_counts, SourceGeometry};
use super::spatial_registration::{text_of, Item};
use super::types::ReadError;

/// The largest volume that is read, in voxels.
const MAX_FILE_VOXELS: u64 = 1 << 32;

pub(super) enum VolumeFileError {
    Read(ReadError),
    /// What is wrong with the file.
    Volume(String),
}

/// The voxels of a volume.
#[derive(Clone, Debug)]
pub(super) struct Grid {
    pub dims: [usize; 3],
    /// From a voxel's indices to its centre in the patient (LPS, millimetres), three rows of four
    /// numbers. `None`: the file doesn't say it.
    pub to_patient: Option<[[f64; 4]; 3]>,
}

/// How a file stores a number.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Stored {
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    U64,
    I64,
    F32,
    F64,
}

impl Stored {
    fn size(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 1,
            Self::U16 | Self::I16 => 2,
            Self::U32 | Self::I32 | Self::F32 => 4,
            Self::U64 | Self::I64 | Self::F64 => 8,
        }
    }

    fn value(self, bytes: &[u8], big: bool) -> f64 {
        macro_rules! read {
            ($type:ty) => {{
                let mut own = [0; size_of::<$type>()];
                own.copy_from_slice(bytes);
                if big {
                    <$type>::from_be_bytes(own) as f64
                } else {
                    <$type>::from_le_bytes(own) as f64
                }
            }};
        }
        match self {
            Self::U8 => read!(u8),
            Self::I8 => read!(i8),
            Self::U16 => read!(u16),
            Self::I16 => read!(i16),
            Self::U32 => read!(u32),
            Self::I32 => read!(i32),
            Self::U64 => read!(u64),
            Self::I64 => read!(i64),
            Self::F32 => read!(f32),
            Self::F64 => read!(f64),
        }
    }
}

/// The numbers of a file, which are read next.
pub(super) struct Numbers {
    pub count: usize,
    stored: Stored,
    big: bool,
    scale: Option<(f64, f64)>,
}

impl Numbers {
    /// Whether 32 bit floats have all of the numbers, or scaled ones to within their digits. None may
    /// become infinity, and none that isn't 0 may become 0.
    pub fn fit_f32(&self) -> bool {
        let largest = match self.stored {
            Stored::U8 | Stored::I8 | Stored::U16 | Stored::I16 => 65535.0,
            Stored::F32 => f64::from(f32::MAX),
            _ => return false,
        };
        let (slope, intercept) = self.scale.unwrap_or((1.0, 0.0));
        let least = f64::from(f32::MIN_POSITIVE);
        // Of integers, the smallest beside 0 is 1; a float can be as small as there are any.
        let keeps_small = match self.stored {
            Stored::F32 => slope.abs() >= 1.0,
            _ => slope.abs() >= least,
        } && (intercept == 0.0 || intercept.abs() >= least);
        keeps_small && largest * slope.abs() + intercept.abs() <= f64::from(f32::MAX)
    }

    /// Reads them, the first axis first.
    pub fn each(
        self,
        source: &mut dyn Read,
        mut take: impl FnMut(f64),
    ) -> Result<(), VolumeFileError> {
        let mut left = self.count;
        let mut buffer = vec![0; (1 << 16) * self.stored.size()];
        while left > 0 {
            let part = left.min(1 << 16);
            let bytes = &mut buffer[..part * self.stored.size()];
            source
                .read_exact(bytes)
                .map_err(|_| refuse("the file ends before its last voxel does"))?;
            for value in bytes.chunks_exact(self.stored.size()) {
                let value = self.stored.value(value, self.big);
                take(match self.scale {
                    Some((slope, intercept)) => value * slope + intercept,
                    None => value,
                });
            }
            left -= part;
        }
        Ok(())
    }
}

fn refuse(message: impl Into<String>) -> VolumeFileError {
    VolumeFileError::Volume(message.into())
}

fn io_error(source: std::io::Error) -> VolumeFileError {
    let context = "reading the volume";
    VolumeFileError::Read(ReadError::Io { source, context })
}

/// Reads a volume of up to three dimensions from a NIfTI-1 file (`.nii`, `.nii.gz`) or an NRRD file with
/// its data in it (raw or gzip): found out from the content. `take` makes of its numbers what is wanted.
pub(super) fn read_volume_file<S>(
    path: &Path,
    take: impl FnOnce(&mut dyn Read, Numbers) -> Result<S, VolumeFileError>,
) -> Result<(Grid, S), VolumeFileError> {
    let mut file = BufReader::new(File::open(path).map_err(io_error)?);
    let mut start = Vec::new();
    (&mut file)
        .take(2)
        .read_to_end(&mut start)
        .map_err(io_error)?;
    let whole = std::io::Cursor::new(start.clone()).chain(file);
    if start == [0x1f, 0x8b] {
        read_file(&mut MultiGzDecoder::new(BufReader::new(whole)), take)
    } else {
        read_file(&mut BufReader::new(whole), take)
    }
}

fn read_file<S>(
    source: &mut dyn Read,
    take: impl FnOnce(&mut dyn Read, Numbers) -> Result<S, VolumeFileError>,
) -> Result<(Grid, S), VolumeFileError> {
    let mut start = [0; 4];
    source.read_exact(&mut start).map_err(io_error)?;
    if &start == b"NRRD" {
        return read_nrrd(source, take);
    }
    match (i32::from_le_bytes(start), i32::from_be_bytes(start)) {
        (348, _) => read_nifti(start, source, false, take),
        (_, 348) => read_nifti(start, source, true, take),
        (540, _) | (_, 540) => Err(refuse(
            "a NIfTI-2 file isn't read: save it as NIfTI-1 or NRRD",
        )),
        _ => Err(refuse("the volume is neither a NIfTI nor an NRRD file")),
    }
}

fn read_nifti<S>(
    start: [u8; 4],
    source: &mut dyn Read,
    big: bool,
    take: impl FnOnce(&mut dyn Read, Numbers) -> Result<S, VolumeFileError>,
) -> Result<(Grid, S), VolumeFileError> {
    let mut header = start.to_vec();
    source
        .take(344)
        .read_to_end(&mut header)
        .map_err(io_error)?;
    if header.len() < 348 || &header[344..347] != b"n+1" {
        return Err(refuse(
            "the NIfTI file has its data in another file, or is cut short",
        ));
    }
    let i16_at = |at: usize| Stored::I16.value(&header[at..at + 2], big) as i64;
    let f32_at = |at: usize| Stored::F32.value(&header[at..at + 4], big);
    let used = i16_at(40);
    if !(1..=7).contains(&used) {
        return Err(refuse("the NIfTI file's dimensions can't be read"));
    }
    let size = |axis: usize| {
        if axis as i64 <= used {
            i16_at(40 + 2 * axis)
        } else {
            1
        }
    };
    if (4..=7).any(|axis| size(axis) > 1) {
        return Err(refuse(
            "the volume has more than three dimensions: give one of three",
        ));
    }
    let dims = checked_dims([size(1), size(2), size(3)])?;
    let stored = match i16_at(70) {
        2 => Stored::U8,
        4 => Stored::I16,
        8 => Stored::I32,
        16 => Stored::F32,
        64 => Stored::F64,
        256 => Stored::I8,
        512 => Stored::U16,
        768 => Stored::U32,
        1024 => Stored::I64,
        1280 => Stored::U64,
        other => {
            return Err(refuse(format!(
                "the NIfTI file's data type {other} isn't read"
            )));
        }
    };
    let step = [f32_at(80), f32_at(84), f32_at(88)];
    let ras = if i16_at(254) > 0 {
        Some([280, 296, 312].map(|row| [0, 4, 8, 12].map(|at| f32_at(row + at))))
    } else if i16_at(252) > 0 {
        let sign = if f32_at(76) < 0.0 { -1.0 } else { 1.0 };
        let turn = rotation_of([f32_at(256), f32_at(260), f32_at(264)]);
        let origin = [f32_at(268), f32_at(272), f32_at(276)];
        Some([0, 1, 2].map(|i| {
            let [a, b, c] = turn[i];
            [a * step[0], b * step[1], c * step[2] * sign, origin[i]]
        }))
    } else {
        None
    };
    // NIfTI counts to the right and to the front, DICOM to the left and to the back.
    let to_patient = ras.map(|[x, y, z]| [x.map(|v| -v), y.map(|v| -v), z]);
    let offset = (f32_at(108).max(348.0)) as u64;
    let skipped = std::io::copy(&mut source.take(offset - 348), &mut std::io::sink());
    skipped.map_err(io_error)?;
    let slope = f32_at(112);
    let scale = (slope != 0.0 && slope.is_finite()).then(|| (slope, f32_at(116)));
    let numbers = Numbers {
        count: dims.iter().product(),
        stored,
        big,
        scale,
    };
    let samples = take(source, numbers)?;
    Ok((Grid { dims, to_patient }, samples))
}

/// The rotation of a unit quaternion given by its last three parts.
fn rotation_of([b, c, d]: [f64; 3]) -> [[f64; 3]; 3] {
    let a = (1.0 - (b * b + c * c + d * d)).max(0.0).sqrt();
    [
        [
            a * a + b * b - c * c - d * d,
            2.0 * (b * c - a * d),
            2.0 * (b * d + a * c),
        ],
        [
            2.0 * (b * c + a * d),
            a * a + c * c - b * b - d * d,
            2.0 * (c * d - a * b),
        ],
        [
            2.0 * (b * d - a * c),
            2.0 * (c * d + a * b),
            a * a + d * d - b * b - c * c,
        ],
    ]
}

fn read_nrrd<S>(
    source: &mut dyn Read,
    take: impl FnOnce(&mut dyn Read, Numbers) -> Result<S, VolumeFileError>,
) -> Result<(Grid, S), VolumeFileError> {
    let mut text = Vec::new();
    let mut byte = [0];
    // The header ends with an empty line.
    while !text.ends_with(b"\n\n") && !text.ends_with(b"\n\r\n") {
        source.read_exact(&mut byte).map_err(io_error)?;
        text.push(byte[0]);
        if text.len() > 1 << 20 {
            return Err(refuse("the NRRD file's header has no end"));
        }
    }
    let text = String::from_utf8_lossy(&text);
    let field = |name: &str| {
        text.lines().find_map(|line| {
            let (key, value) = line.split_once(": ").or_else(|| line.split_once(':'))?;
            // "key:=value" is of the writer's own.
            (key.eq_ignore_ascii_case(name) && !value.starts_with('=')).then(|| value.trim())
        })
    };
    if field("data file").or_else(|| field("datafile")).is_some() {
        return Err(refuse("the NRRD file has its data in another file"));
    }
    let sizes: Vec<i64> = field("sizes")
        .unwrap_or("")
        .split_whitespace()
        .filter_map(|n| n.parse().ok())
        .collect();
    let dims = match sizes[..] {
        [x, y] => [x, y, 1],
        [x, y, z] => [x, y, z],
        _ => {
            return Err(refuse("the volume must have two or three dimensions"));
        }
    };
    let dims = checked_dims(dims)?;
    let stored = match field("type").unwrap_or("").to_ascii_lowercase().as_str() {
        "uchar" | "unsigned char" | "uint8" | "uint8_t" => Stored::U8,
        "signed char" | "int8" | "int8_t" => Stored::I8,
        "short" | "short int" | "signed short" | "signed short int" | "int16" | "int16_t" => {
            Stored::I16
        }
        "ushort" | "unsigned short" | "unsigned short int" | "uint16" | "uint16_t" => Stored::U16,
        "int" | "signed int" | "int32" | "int32_t" => Stored::I32,
        "uint" | "unsigned int" | "uint32" | "uint32_t" => Stored::U32,
        "longlong" | "long long" | "int64" | "int64_t" => Stored::I64,
        "ulonglong" | "unsigned long long" | "uint64" | "uint64_t" => Stored::U64,
        "float" => Stored::F32,
        "double" => Stored::F64,
        other => {
            return Err(refuse(format!("the NRRD file's type {other:?} isn't read")));
        }
    };
    let big = field("endian").is_some_and(|endian| endian.eq_ignore_ascii_case("big"));
    let to_patient = nrrd_geometry(field, sizes.len());
    let numbers = Numbers {
        count: dims.iter().product(),
        stored,
        big,
        scale: None,
    };
    let skip = |names: [&str; 2], what: &str| match names.iter().find_map(|name| field(name)) {
        None => Ok(0),
        Some(text) => text
            .parse::<u64>()
            .map_err(|_| refuse(format!("the NRRD file's {what} {text:?} isn't read"))),
    };
    // Lines before the data as they are in the file, then bytes of the data once unpacked.
    let lines = skip(["line skip", "lineskip"], "line skip")?;
    let bytes = skip(["byte skip", "byteskip"], "byte skip")?;
    for _ in 0..lines {
        loop {
            source.read_exact(&mut byte).map_err(io_error)?;
            if byte == *b"\n" {
                break;
            }
        }
    }
    let past = |source: &mut dyn Read| {
        let skipped = std::io::copy(&mut source.take(bytes), &mut std::io::sink());
        match skipped.map_err(io_error)? {
            found if found == bytes => Ok(()),
            _ => Err(refuse("the NRRD file ends before its data")),
        }
    };
    let samples = match field("encoding")
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "raw" => {
            past(source)?;
            take(source, numbers)
        }
        "gzip" | "gz" => {
            let mut unpacked = MultiGzDecoder::new(source);
            past(&mut unpacked)?;
            take(&mut unpacked, numbers)
        }
        other => Err(refuse(format!(
            "the NRRD file's encoding {other:?} isn't read"
        ))),
    }?;
    Ok((Grid { dims, to_patient }, samples))
}

fn nrrd_geometry<'a>(
    field: impl Fn(&str) -> Option<&'a str>,
    axes: usize,
) -> Option<[[f64; 4]; 3]> {
    let vector = |text: &str| -> Option<[f64; 3]> {
        let inner = text.trim().strip_prefix('(')?.strip_suffix(')')?;
        let numbers: Option<Vec<f64>> = inner.split(',').map(|n| n.trim().parse().ok()).collect();
        numbers?.try_into().ok()
    };
    let sign = match field("space")?.to_ascii_lowercase().as_str() {
        "left-posterior-superior" | "lps" => [1.0, 1.0, 1.0],
        "right-anterior-superior" | "ras" => [-1.0, -1.0, 1.0],
        "left-anterior-superior" | "las" => [1.0, -1.0, 1.0],
        _ => return None,
    };
    let origin = vector(field("space origin")?)?;
    let directions: Vec<[f64; 3]> = field("space directions")?
        .split_inclusive(')')
        .filter(|part| part.contains('('))
        .map(vector)
        .collect::<Option<_>>()?;
    let directions = match directions[..] {
        [x, y, z] if axes == 3 => [x, y, z],
        // One slice: any step along its normal will do.
        [x, y] if axes == 2 => {
            let normal = cross(x, y);
            let length = dot(normal, normal).sqrt();
            [x, y, normal.map(|v| v / length)]
        }
        _ => return None,
    };
    Some([0, 1, 2].map(|i| {
        [
            directions[0][i],
            directions[1][i],
            directions[2][i],
            origin[i],
        ]
        .map(|v| v * sign[i])
    }))
}

fn checked_dims(dims: [i64; 3]) -> Result<[usize; 3], VolumeFileError> {
    let voxels = dims
        .iter()
        .try_fold(1u64, |n, &size| {
            n.checked_mul(u64::try_from(size).ok().filter(|&size| size > 0)?)
        })
        .filter(|&n| n <= MAX_FILE_VOXELS);
    if voxels.is_none() {
        return Err(refuse(format!(
            "the volume's size, {} x {} x {}, is empty or too large",
            dims[0], dims[1], dims[2]
        )));
    }
    Ok(dims.map(|size| size as usize))
}

/// Where the pixels of an image's frame lie in a volume: the voxel of its first pixel, and the steps for
/// a column and for a row.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Slice {
    start: i64,
    column: i64,
    row: i64,
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn invert(m: &[[f64; 4]; 3]) -> Option<[[f64; 4]; 3]> {
    let c = |r: usize, k: usize| m[r % 3][k % 3];
    let cofactor =
        |r: usize, k: usize| c(r + 1, k + 1) * c(r + 2, k + 2) - c(r + 1, k + 2) * c(r + 2, k + 1);
    let det = c(0, 0) * cofactor(0, 0) + c(0, 1) * cofactor(0, 1) + c(0, 2) * cofactor(0, 2);
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let mut out = [[0.0; 4]; 3];
    for (r, row) in out.iter_mut().enumerate() {
        for k in 0..3 {
            row[k] = cofactor(k, r) / det;
        }
        row[3] = -(0..3).map(|k| row[k] * m[k][3]).sum::<f64>();
    }
    Some(out)
}

impl Grid {
    /// Whether `samples` are its voxels: a volume that a caller made can say anything.
    pub fn check(&self, samples: usize, what: &str) -> Result<(), String> {
        let [x, y, z] = self.dims;
        let voxels = x.checked_mul(y).and_then(|n| n.checked_mul(z));
        if voxels.filter(|&n| n > 0) != Some(samples) {
            return Err(format!(
                "the {what} is {x} x {y} x {z}, but has {samples} voxels"
            ));
        }
        Ok(())
    }

    /// Finds the frame in the volume, a `what`. `Ok(None)`: it lies outside. An error when the pixels of
    /// the two don't coincide: a volume is never resampled here.
    fn slice_of(
        &self,
        to_voxel: &[[f64; 4]; 3],
        position: [f64; 3],
        across: [f64; 3],
        down: [f64; 3],
        size: [usize; 2],
        what: &str,
    ) -> Result<Option<Slice>, String> {
        let apply = |v: [f64; 3], one: f64| {
            [0, 1, 2].map(|r| {
                let m = to_voxel[r];
                m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3] * one
            })
        };
        let (start, column, row) = (apply(position, 1.0), apply(across, 0.0), apply(down, 0.0));
        let whole = |v: [f64; 3]| v.map(f64::round);
        let (whole_column, whole_row) = (whole(column), whole(row));
        // How far the last pixel is off when whole steps are taken.
        let off = [0, 1, 2].map(|i| {
            let far = (column[i] - whole_column[i]).abs() * (size[0] - 1) as f64
                + (row[i] - whole_row[i]).abs() * (size[1] - 1) as f64;
            far.max((start[i] - start[i].round()).abs())
        });
        let one_axis = |v: [f64; 3]| v.iter().filter(|v| **v != 0.0).count() == 1;
        // Of an image of one column or row, no pixel shows that the step leads out of the volume.
        let too_far = |v: [f64; 3]| (0..3).any(|i| v[i].abs() > self.dims[i] as f64);
        if !one_axis(whole_column)
            || !one_axis(whole_row)
            || too_far(whole_column)
            || too_far(whole_row)
            || off.iter().any(|&off| off > 0.1)
        {
            return Err(format!(
                "the {what}'s voxels aren't the images' pixels: it has another spacing, direction or place"
            ));
        }
        let strides = [1, self.dims[0] as i64, (self.dims[0] * self.dims[1]) as i64];
        let along = |v: [f64; 3]| (0..3).map(|i| v[i] as i64 * strides[i]).sum();
        let start = whole(start);
        let mut inside = 0;
        for (across, down) in [
            (0, 0),
            (size[0] - 1, 0),
            (0, size[1] - 1),
            (size[0] - 1, size[1] - 1),
        ] {
            let corner = [0, 1, 2]
                .map(|i| start[i] + whole_column[i] * across as f64 + whole_row[i] * down as f64);
            let is_in = (0..3).all(|i| corner[i] >= 0.0 && corner[i] < self.dims[i] as f64);
            inside += usize::from(is_in);
        }
        match inside {
            4 => Ok(Some(Slice {
                start: along(start),
                column: along(whole_column),
                row: along(whole_row),
            })),
            0 => Ok(None),
            _ => Err(format!("the {what} covers only a part of an image")),
        }
    }
}

/// The frames of the images that a volume has.
pub(super) struct PlacedImages {
    /// Columns and rows of each.
    pub size: [usize; 2],
    /// They have positions in the patient, and are in their order along the normal.
    pub in_patient: bool,
    /// The number of the image, its frame, and where it lies.
    pub slices: Vec<(u32, u32, Slice)>,
}

impl PlacedImages {
    /// The `layout` of an object on them.
    pub fn layout(&self) -> FrameLayout {
        if self.in_patient {
            FrameLayout::Planes
        } else {
            FrameLayout::Image
        }
    }
}

/// Finds the images `sources` in a volume, of which `what` says what it is and what it has: a mask has
/// segments. With positions in the patient, the volume has to say where it lies too, on the images' own
/// pixels in any order and direction. Images without any (X-rays, a cine) are taken in the order of their
/// Instance Numbers, and the volume has their columns, rows and frames. When only some of the images say
/// where they lie, or it isn't clear in which order they are, that is refused. Voxels that hold something, by `holds`, have to be in an image.
pub(super) fn place_images(
    grid: &Grid,
    sources: &[Item],
    [what, content]: [&str; 2],
    holds: impl Fn(usize) -> bool,
) -> Result<PlacedImages, String> {
    let first = sources
        .first()
        .ok_or_else(|| "there are no images".to_owned())?;
    let size_of = |source: &Item| {
        let of = |tag| number_of::<usize>(source, tag).filter(|&n| n > 0);
        Some([of(tags::COLUMNS)?, of(tags::ROWS)?])
    };
    let size =
        size_of(first).ok_or_else(|| "the first image has no size: is it one?".to_owned())?;
    let [columns, rows] = size;

    // Every frame of every image, and where it is in the mask.
    let mut slices: Vec<(u32, u32, Slice)> = Vec::new();
    let mut frames_of_all = Vec::new();
    if sources.iter().any(|source| size_of(source) != Some(size)) {
        return Err("the images aren't all of one size".to_owned());
    }
    let counts = frame_counts(sources)?;
    for (at, &frames) in counts.iter().enumerate() {
        frames_of_all.extend((0..frames).map(|frame| (at as u32, frame)));
    }
    let geometry = |&(at, frame): &(u32, u32)| {
        let geometry = SourceGeometry::of(&sources[at as usize], frame as usize);
        let [down, across] = geometry.spacing?;
        let (row, column) = halves(geometry.orientation?);
        Some((
            geometry.position?,
            row.map(|v| v * across),
            column.map(|v| v * down),
        ))
    };
    let name = |at: usize| match text_of(&sources[at], tags::SOP_INSTANCE_UID) {
        Some(uid) => format!("image {} ({uid})", at + 1),
        None => format!("image {}", at + 1),
    };
    let has_position = |&(at, frame): &(u32, u32)| {
        let geometry = SourceGeometry::of(&sources[at as usize], frame as usize);
        geometry.position.is_some()
    };
    let in_patient = frames_of_all.iter().any(has_position);
    if in_patient {
        if let Some((at, frame)) = frames_of_all.iter().find(|of| geometry(of).is_none()) {
            return Err(format!(
                "{}, frame {frame}, doesn't say where it lies in the patient, but others do: position, orientation and pixel spacing are needed",
                name(*at as usize)
            ));
        }
        let frame_of = |source: &Item| text_of(source, tags::FRAME_OF_REFERENCE_UID);
        if let Some(at) = sources.iter().position(|source| frame_of(source).is_none()) {
            return Err(format!(
                "{} has a position in the patient, but names no Frame of Reference",
                name(at)
            ));
        }
        if let Some(at) = sources.iter().position(|s| frame_of(s) != frame_of(first)) {
            return Err(format!(
                "{} is in another Frame of Reference than the first image",
                name(at)
            ));
        }
        let to_patient = grid.to_patient.as_ref().ok_or_else(|| {
            format!("the {what} doesn't say where it lies in the patient, but the images do")
        })?;
        let to_voxel =
            invert(to_patient).ok_or_else(|| format!("the {what}'s axes don't span a volume"))?;
        for frame in &frames_of_all {
            let Some((position, across, down)) = geometry(frame) else {
                continue;
            };
            let slice = grid.slice_of(&to_voxel, position, across, down, size, what)?;
            slices.extend(slice.map(|slice| (frame.0, frame.1, slice)));
        }
        // Along the normal, whatever the order of the files.
        let normal = geometry(&frames_of_all[0]).map(|(_, across, down)| cross(across, down));
        let height = |(source, frame, _): &(u32, u32, Slice)| {
            let position = geometry(&(*source, *frame)).map(|(position, ..)| position);
            dot(position.unwrap_or_default(), normal.unwrap_or_default())
        };
        slices.sort_by(|a, b| height(a).total_cmp(&height(b)));
        let mut used: Vec<_> = slices.iter().map(|(_, _, slice)| slice.start).collect();
        used.sort_unstable();
        used.dedup();
        if used.len() < slices.len() {
            return Err(format!(
                "several images lie on one slice of the {what}: give the images of one series"
            ));
        }
        // Something would be lost without a word if a part without an image held anything. As many pixels
        // as voxels are no proof that there is none: images can cross.
        let mut seen = vec![false; grid.dims.iter().product()];
        for (_, _, slice) in &slices {
            for at in voxels_of(*slice, size) {
                seen[at] = true;
            }
        }
        if seen.iter().enumerate().any(|(at, seen)| !seen && holds(at)) {
            return Err(format!(
                "the {what} has {content} where there is no image: are all images of the series given?"
            ));
        }
    } else {
        if sources.len() > 1 {
            if grid.to_patient.is_some() {
                return Err(format!(
                    "the {what} says where it lies in the patient, but {} doesn't: give one image at a time, or a {what} without a position in the order of the images",
                    name(0)
                ));
            }
            let mut order = Vec::new();
            for (at, source) in sources.iter().enumerate() {
                let number = number_of::<i64>(source, tags::INSTANCE_NUMBER).ok_or_else(|| {
                    format!(
                        "{} has neither a position nor an Instance Number: which slice of the {what} it is can't be told",
                        name(at)
                    )
                })?;
                order.push((number, at as u32));
            }
            order.sort_unstable();
            if let Some(pair) = order.windows(2).find(|pair| pair[0].0 == pair[1].0) {
                return Err(format!(
                    "{} and {} have no position and the same Instance Number: which slice of the {what} each is can't be told",
                    name(pair[0].1 as usize),
                    name(pair[1].1 as usize)
                ));
            }
            frames_of_all = order
                .iter()
                .flat_map(|&(_, at)| (0..counts[at as usize]).map(move |frame| (at, frame)))
                .collect();
        }
        if grid.dims != [columns, rows, frames_of_all.len()] {
            return Err(format!(
                "the {what} is {} x {} x {}, but the images have {columns} columns, {rows} rows and {} frames",
                grid.dims[0], grid.dims[1], grid.dims[2], frames_of_all.len()
            ));
        }
        for (at, &(source, frame)) in frames_of_all.iter().enumerate() {
            slices.push((
                source,
                frame,
                Slice {
                    start: (at * columns * rows) as i64,
                    column: 1,
                    row: columns as i64,
                },
            ));
        }
    }
    Ok(PlacedImages {
        size,
        in_patient,
        slices,
    })
}

/// The voxels of an image's pixels, row by row.
pub(super) fn voxels_of(slice: Slice, [columns, rows]: [usize; 2]) -> impl Iterator<Item = usize> {
    (0..rows as i64).flat_map(move |row| {
        let start = slice.start + row * slice.row;
        (0..columns as i64).map(move |column| (start + column * slice.column) as usize)
    })
}
