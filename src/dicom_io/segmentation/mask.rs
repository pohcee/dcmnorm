//! A mask from another program (NIfTI or NRRD) as a segmentation of the images that it was made on.

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use flate2::read::MultiGzDecoder;
use serde_json::{json, Value as Json};

use super::*;
use crate::dicom_io::derived_object::ObjectBuildEnv;
use crate::dicom_io::placed_frames_write::SourceGeometry;

/// The largest mask that is read, in voxels.
const MAX_MASK_VOXELS: u64 = 1 << 32;

/// The voxels of a mask, the first axis first.
#[derive(Clone, Debug, PartialEq)]
pub enum MaskSamples {
    /// Every value is a whole number: 0 for none, else the number of a segment.
    Labels(Vec<u16>),
    /// Shares, 0 to 1.
    Shares(Vec<f32>),
}

#[derive(Clone, Debug)]
pub struct MaskVolume {
    pub dims: [usize; 3],
    /// From a voxel's indices to its centre in the patient (LPS, millimetres), three rows of four
    /// numbers. `None`: the file doesn't say it.
    pub to_patient: Option<[[f64; 4]; 3]>,
    pub samples: MaskSamples,
}

/// How a file stores a number.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Stored {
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

fn mask_error(message: impl Into<String>) -> SegmentationError {
    SegmentationError::Volume(message.into())
}

fn io_error(source: std::io::Error) -> SegmentationError {
    let context = "reading the mask";
    SegmentationError::Read(ReadError::Io { source, context })
}

/// Reads a mask of up to three dimensions from a NIfTI-1 file (`.nii`, `.nii.gz`) or an NRRD file with its
/// data in it (raw or gzip): found out from the content.
pub fn read_mask_volume(path: impl AsRef<Path>) -> Result<MaskVolume, SegmentationError> {
    let mut file = BufReader::new(File::open(path.as_ref()).map_err(io_error)?);
    let mut start = Vec::new();
    (&mut file)
        .take(2)
        .read_to_end(&mut start)
        .map_err(io_error)?;
    let whole = std::io::Cursor::new(start.clone()).chain(file);
    if start == [0x1f, 0x8b] {
        read_mask(&mut MultiGzDecoder::new(BufReader::new(whole)))
    } else {
        read_mask(&mut BufReader::new(whole))
    }
}

fn read_mask(source: &mut dyn Read) -> Result<MaskVolume, SegmentationError> {
    let mut start = [0; 4];
    source.read_exact(&mut start).map_err(io_error)?;
    if &start == b"NRRD" {
        return read_nrrd(source);
    }
    match (i32::from_le_bytes(start), i32::from_be_bytes(start)) {
        (348, _) => read_nifti(start, source, false),
        (_, 348) => read_nifti(start, source, true),
        (540, _) | (_, 540) => Err(mask_error(
            "a NIfTI-2 mask isn't read: save it as NIfTI-1 or NRRD",
        )),
        _ => Err(mask_error("the mask is neither a NIfTI nor an NRRD file")),
    }
}

fn read_nifti(
    start: [u8; 4],
    source: &mut dyn Read,
    big: bool,
) -> Result<MaskVolume, SegmentationError> {
    let mut header = start.to_vec();
    source
        .take(344)
        .read_to_end(&mut header)
        .map_err(io_error)?;
    if header.len() < 348 || &header[344..347] != b"n+1" {
        return Err(mask_error(
            "the NIfTI file has its data in another file, or is cut short",
        ));
    }
    let i16_at = |at: usize| Stored::I16.value(&header[at..at + 2], big) as i64;
    let f32_at = |at: usize| Stored::F32.value(&header[at..at + 4], big);
    let used = i16_at(40);
    if !(1..=7).contains(&used) {
        return Err(mask_error("the NIfTI file's dimensions can't be read"));
    }
    let size = |axis: usize| {
        if axis as i64 <= used {
            i16_at(40 + 2 * axis)
        } else {
            1
        }
    };
    if (4..=7).any(|axis| size(axis) > 1) {
        return Err(mask_error(
            "the mask has more than three dimensions: give one volume of segment numbers",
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
            return Err(mask_error(format!(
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
    let samples = read_samples(source, dims, stored, big, scale)?;
    Ok(MaskVolume {
        dims,
        to_patient,
        samples,
    })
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

fn read_nrrd(source: &mut dyn Read) -> Result<MaskVolume, SegmentationError> {
    let mut text = Vec::new();
    let mut byte = [0];
    // The header ends with an empty line.
    while !text.ends_with(b"\n\n") && !text.ends_with(b"\n\r\n") {
        source.read_exact(&mut byte).map_err(io_error)?;
        text.push(byte[0]);
        if text.len() > 1 << 20 {
            return Err(mask_error("the NRRD file's header has no end"));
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
        return Err(mask_error("the NRRD file has its data in another file"));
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
            return Err(mask_error(
                "the mask must have two or three dimensions: give one volume of segment numbers",
            ));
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
            return Err(mask_error(format!(
                "the NRRD file's type {other:?} isn't read"
            )));
        }
    };
    let big = field("endian").is_some_and(|endian| endian.eq_ignore_ascii_case("big"));
    let to_patient = nrrd_geometry(field, sizes.len());
    let samples = match field("encoding")
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "raw" => read_samples(source, dims, stored, big, None),
        "gzip" | "gz" => read_samples(&mut MultiGzDecoder::new(source), dims, stored, big, None),
        other => Err(mask_error(format!(
            "the NRRD file's encoding {other:?} isn't read"
        ))),
    }?;
    Ok(MaskVolume {
        dims,
        to_patient,
        samples,
    })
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
    if directions.len() != axes || axes != 3 {
        return None;
    }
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

fn checked_dims(dims: [i64; 3]) -> Result<[usize; 3], SegmentationError> {
    let voxels = dims
        .iter()
        .try_fold(1u64, |n, &size| {
            n.checked_mul(u64::try_from(size).ok().filter(|&size| size > 0)?)
        })
        .filter(|&n| n <= MAX_MASK_VOXELS);
    if voxels.is_none() {
        return Err(mask_error(format!(
            "the mask's size, {} x {} x {}, is empty or too large",
            dims[0], dims[1], dims[2]
        )));
    }
    Ok(dims.map(|size| size as usize))
}

fn read_samples(
    source: &mut dyn Read,
    dims: [usize; 3],
    stored: Stored,
    big: bool,
    scale: Option<(f64, f64)>,
) -> Result<MaskSamples, SegmentationError> {
    let count: usize = dims.iter().product();
    let mut labels: Vec<u16> = Vec::new();
    let mut shares: Option<Vec<f32>> = None;
    let mut left = count;
    let mut buffer = vec![0; (1 << 16) * stored.size()];
    while left > 0 {
        let part = left.min(1 << 16);
        let bytes = &mut buffer[..part * stored.size()];
        source
            .read_exact(bytes)
            .map_err(|_| mask_error("the mask file ends before its last voxel does"))?;
        for value in bytes.chunks_exact(stored.size()) {
            let mut value = stored.value(value, big);
            if let Some((slope, intercept)) = scale {
                value = value * slope + intercept;
            }
            if let Some(shares) = &mut shares {
                shares.push(value as f32);
            } else if value.fract() == 0.0 && (0.0..=65535.0).contains(&value) {
                labels.push(value as u16);
            } else {
                // Something in between: they are all shares.
                let mut all: Vec<f32> = labels.iter().map(|&v| f32::from(v)).collect();
                all.push(value as f32);
                labels = Vec::new();
                shares = Some(all);
            }
        }
        left -= part;
    }
    let Some(shares) = shares else {
        return Ok(MaskSamples::Labels(labels));
    };
    if let Some(value) = shares.iter().find(|v| !(0.0..=1.0).contains(*v)) {
        return Err(mask_error(format!(
            "the mask has the value {value}: whole numbers from 0 to 65535 are segments, anything from 0 to 1 a share"
        )));
    }
    Ok(MaskSamples::Shares(shares))
}

/// Where the pixels of an image's frame lie in a mask: the voxel of its first pixel, and the steps for
/// a column and for a row.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Slice {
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

impl MaskVolume {
    /// Finds the frame in the mask. `Ok(None)`: it lies outside. An error when the pixels of the two
    /// don't coincide: a mask is never resampled here.
    fn slice_of(
        &self,
        to_voxel: &[[f64; 4]; 3],
        position: [f64; 3],
        across: [f64; 3],
        down: [f64; 3],
        size: [usize; 2],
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
        if !one_axis(whole_column) || !one_axis(whole_row) || off.iter().any(|&off| off > 0.1) {
            return Err(
                "the mask's voxels aren't the images' pixels: it has another spacing, direction or place"
                    .to_owned(),
            );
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
            _ => Err("the mask covers only a part of an image".to_owned()),
        }
    }
}

/// Makes a segmentation of a mask and the images that it was made on. `changes` are members of the
/// description ([`build_segmentation`]), such as `segments`: those are numbered as in the mask, and
/// written as 1, 2, 3 in a binary segmentation. Without them each number of the mask is "Segment N".
///
/// With positions in the patient, the mask has to say where it lies too, on the images' own pixels in
/// any order and direction. Without (an X-ray, a cine) the mask has the images' columns, rows and
/// frames. Frames that hold nothing aren't written.
pub fn build_segmentation_from_mask(
    mask: &MaskVolume,
    sources: &[Item],
    kind: SegmentationKind,
    changes: &Json,
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, SegmentationError> {
    let invalid = |message: String| SegmentationError::Invalid(message);
    let first = sources
        .first()
        .ok_or_else(|| invalid("there are no images".to_owned()))?;
    let size = |source: &Item| {
        let of = |tag| number_of::<usize>(source, tag).filter(|&n| n > 0);
        Some([of(tags::COLUMNS)?, of(tags::ROWS)?])
    };
    let of_first =
        size(first).ok_or_else(|| invalid("the first image has no size: is it one?".to_owned()))?;
    let [columns, rows] = of_first;

    // Every frame of every image, and where it is in the mask.
    let mut slices: Vec<(u32, u32, Slice)> = Vec::new();
    let mut frames_of_all = Vec::new();
    for (at, source) in sources.iter().enumerate() {
        if size(source) != Some(of_first) {
            return Err(invalid("the images aren't all of one size".to_owned()));
        }
        let frames = number_of::<u32>(source, tags::NUMBER_OF_FRAMES).unwrap_or(1);
        frames_of_all.extend((0..frames.max(1)).map(|frame| (at as u32, frame)));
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
    let in_patient = text_of(first, tags::FRAME_OF_REFERENCE_UID).is_some()
        && frames_of_all.iter().all(|frame| geometry(frame).is_some());
    if in_patient {
        let to_patient = mask.to_patient.as_ref().ok_or_else(|| {
            invalid(
                "the mask doesn't say where it lies in the patient, but the images do".to_owned(),
            )
        })?;
        let to_voxel = invert(to_patient)
            .ok_or_else(|| invalid("the mask's axes don't span a volume".to_owned()))?;
        for frame in &frames_of_all {
            let Some((position, across, down)) = geometry(frame) else {
                continue;
            };
            let slice = mask
                .slice_of(&to_voxel, position, across, down, of_first)
                .map_err(invalid)?;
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
            return Err(invalid(
                "several images lie on one slice of the mask: give the images of one series"
                    .to_owned(),
            ));
        }
        let voxels = mask.dims.iter().product::<usize>();
        if slices.len() * columns * rows != voxels {
            // Something would be lost without a word if that part held a segment.
            let mut seen = vec![false; voxels];
            for (_, _, slice) in &slices {
                for at in voxels_of(*slice, of_first) {
                    seen[at] = true;
                }
            }
            let lost = (0..voxels).any(|at| !seen[at] && mask.value(at) != 0.0);
            if lost {
                return Err(invalid(
                    "the mask has segments where there is no image: are all images of the series given?"
                        .to_owned(),
                ));
            }
        }
    } else {
        if mask.dims != [columns, rows, frames_of_all.len()] {
            return Err(invalid(format!(
                "the mask is {} x {} x {}, but the images have {columns} columns, {rows} rows and {} frames",
                mask.dims[0], mask.dims[1], mask.dims[2], frames_of_all.len()
            )));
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

    // What is on each slice.
    let shares = matches!(mask.samples, MaskSamples::Shares(_));
    if shares && kind != SegmentationKind::Fractional {
        return Err(invalid(format!(
            "the mask holds shares between 0 and 1: write it as fractional, not {}",
            kind.name()
        )));
    }
    let mut on_slice: Vec<Vec<u16>> = Vec::new();
    let mut all = vec![false; 1 << 16];
    for (_, _, slice) in &slices {
        let mut present = vec![false; 1 << 16];
        for at in voxels_of(*slice, of_first) {
            let number = match &mask.samples {
                MaskSamples::Labels(labels) => labels[at],
                MaskSamples::Shares(shares) => u16::from(shares[at] > 0.0),
            };
            present[usize::from(number)] = true;
        }
        let found: Vec<u16> = (1..=65535).filter(|&n| present[usize::from(n)]).collect();
        for &number in &found {
            all[usize::from(number)] = true;
        }
        on_slice.push(found);
    }
    let present: Vec<u16> = (1..=65535).filter(|&n| all[usize::from(n)]).collect();
    if present.is_empty() {
        return Err(invalid("the mask is empty".to_owned()));
    }

    let mut spec = json!({});
    for (key, value) in changes.as_object().into_iter().flatten() {
        spec[key.as_str()] = value.clone();
    }
    let given = spec.get("segments").and_then(Json::as_array).cloned();
    let mut segments = given.unwrap_or_else(|| {
        let name = |number| json!({ "number": number, "label": format!("Segment {number}") });
        present.iter().map(name).collect()
    });
    // A label map's description names its background, too.
    segments.retain(|segment| segment.get("number").and_then(Json::as_u64) != Some(0));
    let mut numbers = Vec::new();
    for (at, segment) in segments.iter().enumerate() {
        let number = segment.get("number").and_then(Json::as_u64);
        let number = number
            .and_then(|n| u16::try_from(n).ok())
            .filter(|&n| n > 0);
        numbers.push(number.ok_or_else(|| {
            invalid(format!(
                "segments[{at}].number must be the number in the mask"
            ))
        })?);
    }
    if let Some(number) = present.iter().find(|number| !numbers.contains(number)) {
        return Err(invalid(format!(
            "the mask has the value {number}, which segments doesn't describe"
        )));
    }
    let labels = kind == SegmentationKind::LabelMap;
    if !labels {
        for (at, segment) in segments.iter_mut().enumerate() {
            segment["number"] = json!(at + 1);
        }
    }
    // Slice by slice in a label map, else segment by segment.
    let mut wanted: Vec<(usize, u16)> = Vec::new();
    if labels {
        wanted.extend(
            (0..slices.len())
                .filter(|&at| !on_slice[at].is_empty())
                .map(|at| (at, 0)),
        );
    } else {
        for &number in &numbers {
            let holds = |at: &usize| on_slice[*at].contains(&number);
            wanted.extend((0..slices.len()).filter(holds).map(|at| (at, number)));
        }
    }
    let new_number = |number: u16| {
        numbers
            .iter()
            .position(|&n| n == number)
            .map_or(-1, |at| at as i64 + 1)
    };
    spec["type"] = json!(kind.name());
    spec["layout"] = json!(if in_patient { "planes" } else { "image" });
    spec["segments"] = Json::Array(segments);
    spec["planes"] = slices
        .iter()
        .map(|(source, frame, _)| json!({ "source": source, "sourceFrame": frame }))
        .collect();
    spec["frames"] = json!({
        "segment": wanted.iter().map(|&(_, number)| new_number(number)).collect::<Vec<_>>(),
        "plane": wanted.iter().map(|&(at, _)| at).collect::<Vec<_>>(),
    });
    let wide = labels && numbers.iter().any(|&number| number > 255);
    if labels {
        spec["bytesPerPixel"] = json!(if wide { 2 } else { 1 });
    }
    let max = spec.get("maxFractionalValue").and_then(Json::as_u64);
    let max = max.unwrap_or(255) as f64;
    build_segmentation(&spec, sources, env, |at| {
        let (slice, number) = wanted[at];
        let voxels = voxels_of(slices[slice].2, of_first);
        Ok(match (&mask.samples, kind) {
            (MaskSamples::Shares(shares), _) => voxels
                .map(|at| (f64::from(shares[at]) * max).round() as u8)
                .collect(),
            (MaskSamples::Labels(values), SegmentationKind::LabelMap) if wide => {
                voxels.flat_map(|at| values[at].to_le_bytes()).collect()
            }
            (MaskSamples::Labels(values), SegmentationKind::LabelMap) => {
                voxels.map(|at| values[at] as u8).collect()
            }
            (MaskSamples::Labels(values), _) => {
                let full = if kind == SegmentationKind::Fractional {
                    max as u8
                } else {
                    1
                };
                voxels
                    .map(|at| if values[at] == number { full } else { 0 })
                    .collect()
            }
        })
    })
}

/// The voxels of an image's pixels, row by row.
fn voxels_of(slice: Slice, [columns, rows]: [usize; 2]) -> impl Iterator<Item = usize> {
    (0..rows as i64).flat_map(move |row| {
        let start = slice.start + row * slice.row;
        (0..columns as i64).map(move |column| (start + column * slice.column) as usize)
    })
}

impl MaskVolume {
    fn value(&self, at: usize) -> f32 {
        match &self.samples {
            MaskSamples::Labels(labels) => f32::from(labels[at]),
            MaskSamples::Shares(shares) => shares[at],
        }
    }
}
