//! Painting over a part of a baseline JPEG tile while the rest of it stays as close to what it was
//! as JPEG allows: in the color space the stream is coded in, and encoded again with its own
//! quantization tables, chroma sampling and color markers.

use std::io::Cursor;

use dcmnorm_jpeg::{ColorTransform, Decoder};
use jpeg_encoder::{ColorType, Encoder, QuantizationTableType, SamplingFactor};

/// What the samples of a decoded stream are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum JpegSpace {
    Grey,
    Rgb,
    YCbCr,
}

/// The order quantization values are stored in (T.81 figure A.6), as places in the 8 by 8 block.
const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const SOF0: u8 = 0xC0;
const SOF1: u8 = 0xC1;
const SOS: u8 = 0xDA;
const DQT: u8 = 0xDB;
const APP0: u8 = 0xE0;
const APP14: u8 = 0xEE;

struct Component {
    id: u8,
    horizontal: u8,
    vertical: u8,
    table: usize,
}

/// The markers of a stream up to its first scan.
struct Headers<'a> {
    size: (u16, u16),
    components: Vec<Component>,
    tables: [Option<Box<[u16; 64]>>; 4],
    /// The JFIF and Adobe segments, whole.
    color_markers: Vec<&'a [u8]>,
    has_jfif: bool,
    adobe_transform: Option<u8>,
}

/// The marker segments from `at` up to the first scan: marker, start and end (which includes the
/// marker itself).
fn segments(stream: &[u8]) -> Option<Vec<(u8, usize, usize)>> {
    if stream.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut at = 2;
    let mut found = Vec::new();
    loop {
        while stream.get(at..at + 2)? == [0xFF, 0xFF] {
            at += 1;
        }
        let &[0xFF, marker] = stream.get(at..at + 2)? else {
            return None;
        };
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            at += 2;
            continue;
        }
        let length = stream.get(at + 2..at + 4)?;
        let length = usize::from(u16::from_be_bytes([length[0], length[1]]));
        let end = at + 2 + length;
        if length < 2 || end > stream.len() {
            return None;
        }
        found.push((marker, at, end));
        if marker == SOS {
            return Some(found);
        }
        at = end;
    }
}

/// `None` for a stream that is not Huffman coded, sequential JPEG of 8 bits.
fn headers(stream: &[u8]) -> Option<Headers<'_>> {
    let mut read = Headers {
        size: (0, 0),
        components: Vec::new(),
        tables: [const { None }; 4],
        color_markers: Vec::new(),
        has_jfif: false,
        adobe_transform: None,
    };
    for (marker, start, end) in segments(stream)? {
        let body = &stream[start + 4..end];
        match marker {
            SOF0 | SOF1 => {
                if *body.first()? != 8 {
                    return None;
                }
                let number =
                    |at: usize| Some(u16::from_be_bytes([*body.get(at)?, *body.get(at + 1)?]));
                read.size = (number(3)?, number(1)?);
                for component in 0..usize::from(*body.get(5)?) {
                    let part = body.get(6 + component * 3..9 + component * 3)?;
                    read.components.push(Component {
                        id: part[0],
                        horizontal: part[1] >> 4,
                        vertical: part[1] & 15,
                        table: usize::from(part[2]),
                    });
                }
            }
            // Another kind of frame, or arithmetic coding.
            0xC2..=0xCF if marker != 0xC4 && marker != 0xC8 => return None,
            DQT => {
                let mut rest = body;
                while let Some((&head, values)) = rest.split_first() {
                    let bytes = if head >> 4 == 0 { 1 } else { 2 };
                    let values = values.get(..64 * bytes)?;
                    let mut table = Box::new([0; 64]);
                    for (value, place) in values.chunks_exact(bytes).zip(ZIGZAG) {
                        table[place] = value
                            .iter()
                            .fold(0, |all, &byte| all << 8 | u16::from(byte));
                    }
                    *read.tables.get_mut(usize::from(head & 15))? = Some(table);
                    rest = &rest[1 + 64 * bytes..];
                }
            }
            APP0 if body.starts_with(b"JFIF\0") => {
                read.has_jfif = true;
                read.color_markers.push(&stream[start..end]);
            }
            APP14 if body.starts_with(b"Adobe") => {
                read.adobe_transform = body.get(11).copied();
                read.color_markers.push(&stream[start..end]);
            }
            _ => {}
        }
    }
    (!read.components.is_empty()).then_some(read)
}

impl Headers<'_> {
    /// `says_rgb`: what the DICOM header says, which decides where the stream does not.
    fn space(&self, says_rgb: bool) -> JpegSpace {
        let ids: Vec<u8> = self
            .components
            .iter()
            .map(|component| component.id)
            .collect();
        match (ids.as_slice(), self.adobe_transform) {
            ([_], _) => JpegSpace::Grey,
            (_, Some(0)) => JpegSpace::Rgb,
            (_, Some(_)) => JpegSpace::YCbCr,
            (b"RGB", None) => JpegSpace::Rgb,
            ([1, 2, 3], None) => JpegSpace::YCbCr,
            _ if self.has_jfif || !says_rgb => JpegSpace::YCbCr,
            _ => JpegSpace::Rgb,
        }
    }

    /// The quantization tables for the encoder, which has one for the first component and one for
    /// the others: where those differ, the finer value of the two, so that nothing gets coarser.
    fn encoder_tables(&self) -> Option<[QuantizationTableType; 2]> {
        let table = |component: &Component| {
            let table = self.tables.get(component.table)?.clone()?;
            // The encoder writes tables of 8 bits.
            table
                .iter()
                .all(|value| (1..=255).contains(value))
                .then_some(table)
        };
        let first = table(self.components.first()?)?;
        let mut others = self.components[1..].iter().map(table);
        let mut other = match others.next() {
            Some(table) => table?,
            None => first.clone(),
        };
        for table in others {
            for (value, more) in other.iter_mut().zip(table?.iter()) {
                *value = (*value).min(*more);
            }
        }
        Some([first, other].map(QuantizationTableType::Custom))
    }

    fn sampling(&self) -> SamplingFactor {
        let same = SamplingFactor::F_1_1;
        let [first, second, third] = self.components.as_slice() else {
            return same;
        };
        let chroma = (second.horizontal, second.vertical);
        if chroma != (third.horizontal, third.vertical)
            || chroma.0 == 0
            || chroma.1 == 0
            || !first.horizontal.is_multiple_of(chroma.0)
            || !first.vertical.is_multiple_of(chroma.1)
            // The encoder writes these as a scan for each component. Full resolution loses nothing.
            || first.horizontal / chroma.0 > 2
            || first.vertical / chroma.1 > 2
        {
            return same;
        }
        SamplingFactor::from_factors(first.horizontal / chroma.0, first.vertical / chroma.1)
            .unwrap_or(same)
    }
}

/// `stream` with `paint` applied to its samples, interleaved, in the space `paint` is told.
/// `None` when the stream is of a kind this does not handle: nothing was painted then.
pub(super) fn repaint_jpeg<E>(
    stream: &[u8],
    (columns, rows): (u16, u16),
    says_rgb: bool,
    paint: impl FnOnce(&mut [u8], JpegSpace) -> Result<(), E>,
) -> Result<Option<Vec<u8>>, E> {
    let Some(headers) = headers(stream) else {
        return Ok(None);
    };
    let count = headers.components.len();
    if headers.size != (columns, rows) || !matches!(count, 1 | 3) {
        return Ok(None);
    }
    let mut decoder = Decoder::new(Cursor::new(stream));
    if count == 3 {
        // Takes the samples for RGB, which means as they are.
        decoder.set_color_transform(ColorTransform::RGB);
    }
    let expected = usize::from(columns) * usize::from(rows) * count;
    let Ok(mut samples) = decoder.decode() else {
        return Ok(None);
    };
    if samples.len() != expected {
        return Ok(None);
    }
    paint(&mut samples, headers.space(says_rgb))?;

    let mut encoded = Vec::with_capacity(stream.len());
    let mut encoder = Encoder::new(&mut encoded, 95);
    encoder.set_progressive(false);
    if let Some([first, others]) = headers.encoder_tables() {
        encoder.set_quantization_tables(first, others);
    }
    encoder.set_sampling_factor(headers.sampling());
    // The samples are in the space they are stored in: the encoder converts nothing.
    let color = if count == 1 {
        ColorType::Luma
    } else {
        ColorType::Ycbcr
    };
    if encoder.encode(&samples, columns, rows, color).is_err() {
        return Ok(None);
    }
    Ok(with_color_markers_of(&headers, &encoded))
}

/// `encoded` with the JFIF and Adobe segments and the component identifiers of the source, by
/// which a decoder tells the color space.
fn with_color_markers_of(headers: &Headers, encoded: &[u8]) -> Option<Vec<u8>> {
    let mut out = vec![0xFF, 0xD8];
    for marker in &headers.color_markers {
        out.extend_from_slice(marker);
    }
    let mut at = 2;
    for (marker, start, end) in segments(encoded)? {
        if !matches!(marker, APP0 | APP14) {
            let from = out.len();
            out.extend_from_slice(&encoded[start..end]);
            let (first, step) = match marker {
                SOF0 => (10, 3),
                SOS => (5, 2),
                _ => (0, 0),
            };
            if step > 0 {
                for (index, component) in headers.components.iter().enumerate() {
                    *out.get_mut(from + first + index * step)? = component.id;
                }
            }
        }
        at = end;
    }
    out.extend_from_slice(&encoded[at..]);
    Some(out)
}
