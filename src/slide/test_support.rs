//! A small TIFF / BigTIFF writer and image helpers for the slide tests: every test file is made
//! here, in code; no slide file is checked in.

use super::tiff::*;

/// An entry value.
#[derive(Clone, Debug)]
pub enum Val {
    Short(Vec<u16>),
    Long(Vec<u32>),
    Ascii(String),
    Undefined(Vec<u8>),
    Rational(Vec<(u32, u32)>),
    SLong(Vec<i32>),
    Float(Vec<f32>),
}

/// One image directory to write. `blocks` are the tile (or strip) bytes in TIFF order;
/// their offsets and byte counts are written by the writer (TileOffsets/TileByteCounts when
/// `tiled`, else StripOffsets/StripByteCounts). A block of `None` is left out (offset 0).
#[derive(Clone, Debug, Default)]
pub struct TestIfd {
    pub entries: Vec<(u16, Val)>,
    pub blocks: Vec<Option<Vec<u8>>>,
    pub tiled: bool,
    pub sub_ifds: Vec<TestIfd>,
}

pub struct TiffWriter {
    big: bool,
    little: bool,
    out: Vec<u8>,
}

impl TiffWriter {
    fn u16b(&self, v: u16) -> [u8; 2] {
        if self.little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        }
    }
    fn u32b(&self, v: u32) -> [u8; 4] {
        if self.little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        }
    }
    fn u64b(&self, v: u64) -> [u8; 8] {
        if self.little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        }
    }
    fn offset_bytes(&self, v: u64) -> Vec<u8> {
        if self.big {
            self.u64b(v).to_vec()
        } else {
            self.u32b(v as u32).to_vec()
        }
    }
    fn align(&mut self) {
        if self.out.len() % 2 == 1 {
            self.out.push(0);
        }
    }

    /// Encodes a value: (type, count, bytes).
    fn encode(&self, value: &Val) -> (u16, u64, Vec<u8>) {
        match value {
            Val::Short(v) => (
                3,
                v.len() as u64,
                v.iter().flat_map(|x| self.u16b(*x)).collect(),
            ),
            Val::Long(v) => (
                4,
                v.len() as u64,
                v.iter().flat_map(|x| self.u32b(*x)).collect(),
            ),
            Val::Ascii(s) => {
                let mut b = s.as_bytes().to_vec();
                b.push(0);
                (2, b.len() as u64, b)
            }
            Val::Undefined(b) => (7, b.len() as u64, b.clone()),
            Val::Rational(v) => (
                5,
                v.len() as u64,
                v.iter()
                    .flat_map(|(n, d)| [self.u32b(*n), self.u32b(*d)].concat())
                    .collect(),
            ),
            Val::SLong(v) => (
                9,
                v.len() as u64,
                v.iter().flat_map(|x| self.u32b(*x as u32)).collect(),
            ),
            Val::Float(v) => (
                11,
                v.len() as u64,
                v.iter().flat_map(|x| self.u32b(x.to_bits())).collect(),
            ),
        }
    }

    /// Writes one IFD (its blocks, values and sub IFDs first); returns its offset and the
    /// position of its next-IFD pointer.
    fn write_ifd(&mut self, ifd: &TestIfd) -> (u64, usize) {
        // blocks
        let mut offsets = Vec::new();
        let mut counts = Vec::new();
        for block in &ifd.blocks {
            match block {
                Some(bytes) => {
                    self.align();
                    offsets.push(self.out.len() as u64);
                    counts.push(bytes.len() as u64);
                    self.out.extend_from_slice(bytes);
                }
                None => {
                    offsets.push(0);
                    counts.push(0);
                }
            }
        }
        let subs: Vec<u64> = ifd
            .sub_ifds
            .iter()
            .map(|sub| self.write_ifd(sub).0)
            .collect();
        // entries: (tag, type, count, raw bytes)
        let mut entries: Vec<(u16, u16, u64, Vec<u8>)> = ifd
            .entries
            .iter()
            .map(|(tag, value)| {
                let (kind, count, bytes) = self.encode(value);
                (*tag, kind, count, bytes)
            })
            .collect();
        let wide = |w: &Self, values: &[u64]| -> (u16, Vec<u8>) {
            if w.big {
                (16, values.iter().flat_map(|v| w.u64b(*v)).collect())
            } else {
                (4, values.iter().flat_map(|v| w.u32b(*v as u32)).collect())
            }
        };
        if !ifd.blocks.is_empty() {
            let (offset_tag, count_tag) = if ifd.tiled {
                (TAG_TILE_OFFSETS, TAG_TILE_BYTE_COUNTS)
            } else {
                (TAG_STRIP_OFFSETS, TAG_STRIP_BYTE_COUNTS)
            };
            let (kind, bytes) = wide(self, &offsets);
            entries.push((offset_tag, kind, offsets.len() as u64, bytes));
            let (kind, bytes) = wide(self, &counts);
            entries.push((count_tag, kind, counts.len() as u64, bytes));
        }
        if !subs.is_empty() {
            let (kind, bytes) = wide(self, &subs);
            entries.push((
                TAG_SUB_IFDS,
                if self.big { 18 } else { 13 },
                subs.len() as u64,
                bytes.clone(),
            ));
            let _ = kind;
        }
        entries.sort_by_key(|e| e.0);
        let inline = if self.big { 8 } else { 4 };
        // out-of-line values
        let mut value_offsets = Vec::new();
        for (_, _, _, bytes) in &entries {
            if bytes.len() > inline {
                self.align();
                value_offsets.push(Some(self.out.len() as u64));
                self.out.extend_from_slice(bytes);
            } else {
                value_offsets.push(None);
            }
        }
        self.align();
        let ifd_offset = self.out.len() as u64;
        if self.big {
            let b = self.u64b(entries.len() as u64);
            self.out.extend_from_slice(&b);
        } else {
            let b = self.u16b(entries.len() as u16);
            self.out.extend_from_slice(&b);
        }
        for ((tag, kind, count, bytes), at) in entries.iter().zip(&value_offsets) {
            let b = self.u16b(*tag);
            self.out.extend_from_slice(&b);
            let b = self.u16b(*kind);
            self.out.extend_from_slice(&b);
            if self.big {
                let b = self.u64b(*count);
                self.out.extend_from_slice(&b);
            } else {
                let b = self.u32b(*count as u32);
                self.out.extend_from_slice(&b);
            }
            let mut field = match at {
                Some(offset) => self.offset_bytes(*offset),
                None => bytes.clone(),
            };
            field.resize(inline, 0);
            self.out.extend_from_slice(&field);
        }
        let next_at = self.out.len();
        let zeros = self.offset_bytes(0);
        self.out.extend_from_slice(&zeros);
        (ifd_offset, next_at)
    }
}

/// Writes a TIFF (or BigTIFF) holding `ifds` as its top-level chain.
pub fn write_tiff(ifds: &[TestIfd], big: bool, little: bool) -> Vec<u8> {
    let mut w = TiffWriter {
        big,
        little,
        out: Vec::new(),
    };
    w.out.extend_from_slice(if little { b"II" } else { b"MM" });
    if big {
        let b = w.u16b(43);
        w.out.extend_from_slice(&b);
        let b = w.u16b(8);
        w.out.extend_from_slice(&b);
        w.out.extend_from_slice(&[0, 0]);
        w.out.extend_from_slice(&[0; 8]);
    } else {
        let b = w.u16b(42);
        w.out.extend_from_slice(&b);
        w.out.extend_from_slice(&[0; 4]);
    }
    let first_pointer = if big { 8 } else { 4 };
    let mut previous_pointer = first_pointer;
    for ifd in ifds {
        let (offset, next_at) = w.write_ifd(ifd);
        let bytes = w.offset_bytes(offset);
        w.out[previous_pointer..previous_pointer + bytes.len()].copy_from_slice(&bytes);
        previous_pointer = next_at;
    }
    w.out
}

/// A test image: `width` x `height` interleaved samples.
#[derive(Clone, Debug)]
pub struct Pixels {
    pub width: u32,
    pub height: u32,
    pub samples: u16,
    pub data: Vec<u8>,
}

/// A smooth RGB pattern (JPEG-friendly), different at every scale.
pub fn rgb_pattern(width: u32, height: u32, seed: u32) -> Pixels {
    let mut data = Vec::with_capacity((width * height * 3) as usize);
    for y in 0..height {
        for x in 0..width {
            let r = ((x * 255) / width.max(1)) as u8;
            let g = ((y * 255) / height.max(1)) as u8;
            let b = (((x / 32 + y / 32 + seed) % 2) * 160 + 40) as u8;
            data.extend_from_slice(&[r, g, b]);
        }
    }
    Pixels {
        width,
        height,
        samples: 3,
        data,
    }
}

/// A 16-bit grey ramp (little-endian samples), for fluorescence channels.
pub fn grey16_pattern(width: u32, height: u32, scale: u16) -> Pixels {
    let mut data = Vec::with_capacity((width * height * 2) as usize);
    for y in 0..height {
        for x in 0..width {
            let v = ((x + y * 3) as u16).wrapping_mul(scale);
            data.extend_from_slice(&v.to_le_bytes());
        }
    }
    Pixels {
        width,
        height,
        samples: 1,
        data,
    }
}

/// A tile cut from the image, padded to the tile size by repeating the edge.
pub fn tile_of(
    image: &Pixels,
    column: u32,
    row: u32,
    tw: u32,
    th: u32,
    bytes_per_sample: usize,
) -> Vec<u8> {
    let px = usize::from(image.samples) * bytes_per_sample;
    let mut out = Vec::with_capacity(tw as usize * th as usize * px);
    for y in 0..th {
        let sy = (row * th + y).min(image.height - 1);
        for x in 0..tw {
            let sx = (column * tw + x).min(image.width - 1);
            let at = (sy as usize * image.width as usize + sx as usize) * px;
            out.extend_from_slice(&image.data[at..at + px]);
        }
    }
    out
}

/// Encodes interleaved 8-bit RGB as a full JPEG. With `rgb_components` the samples are coded
/// as they are (no YCbCr conversion, 4:4:4), as RGB-photometric TIFF JPEG is.
pub fn encode_jpeg(data: &[u8], width: u32, height: u32, rgb_components: bool) -> Vec<u8> {
    use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
    let mut out = Vec::new();
    let mut encoder = Encoder::new(&mut out, 92);
    let color = if rgb_components {
        encoder.set_sampling_factor(SamplingFactor::R_4_4_4);
        ColorType::Ycbcr
    } else {
        encoder.set_sampling_factor(SamplingFactor::R_4_2_0);
        ColorType::Rgb
    };
    encoder
        .encode(data, width as u16, height as u16, color)
        .expect("jpeg encode");
    if rgb_components {
        strip_markers(&out, &[0xE0])
    } else {
        out
    }
}

/// Encodes 8-bit grey as JPEG.
pub fn encode_jpeg_grey(data: &[u8], width: u32, height: u32) -> Vec<u8> {
    use jpeg_encoder::{ColorType, Encoder};
    let mut out = Vec::new();
    Encoder::new(&mut out, 92)
        .encode(data, width as u16, height as u16, ColorType::Luma)
        .expect("jpeg encode");
    out
}

/// The marker segments of a JPEG up to SOS: (marker, whole segment bytes).
fn segments(jpeg: &[u8]) -> (Vec<(u8, Vec<u8>)>, usize) {
    let mut pos = 2;
    let mut found = Vec::new();
    loop {
        let marker = jpeg[pos + 1];
        let length = u16::from_be_bytes([jpeg[pos + 2], jpeg[pos + 3]]) as usize;
        if marker == 0xDA {
            return (found, pos);
        }
        found.push((marker, jpeg[pos..pos + 2 + length].to_vec()));
        pos += 2 + length;
    }
}

/// Drops marker segments of the given kinds before the scan.
pub fn strip_markers(jpeg: &[u8], drop: &[u8]) -> Vec<u8> {
    let (found, scan) = segments(jpeg);
    let mut out = vec![0xFF, 0xD8];
    for (marker, bytes) in found {
        if !drop.contains(&marker) {
            out.extend_from_slice(&bytes);
        }
    }
    out.extend_from_slice(&jpeg[scan..]);
    out
}

/// Splits a JPEG into a JPEGTables stream (SOI, DQT, DHT, EOI) and an abbreviated stream
/// without those tables, as TIFF writers store tiles.
pub fn split_tables(jpeg: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let (found, _) = segments(jpeg);
    let mut tables = vec![0xFF, 0xD8];
    for (marker, bytes) in &found {
        if *marker == 0xDB || *marker == 0xC4 {
            tables.extend_from_slice(bytes);
        }
    }
    tables.extend_from_slice(&[0xFF, 0xD9]);
    (tables, strip_markers(jpeg, &[0xDB, 0xC4]))
}

/// The usual entries of a tiled image.
pub fn tiled_entries(
    width: u32,
    height: u32,
    tile: u32,
    compression: u16,
    photometric: u16,
    samples: u16,
    bits: u16,
) -> Vec<(u16, Val)> {
    vec![
        (TAG_IMAGE_WIDTH, Val::Long(vec![width])),
        (TAG_IMAGE_LENGTH, Val::Long(vec![height])),
        (
            TAG_BITS_PER_SAMPLE,
            Val::Short(vec![bits; samples as usize]),
        ),
        (TAG_COMPRESSION, Val::Short(vec![compression])),
        (TAG_PHOTOMETRIC, Val::Short(vec![photometric])),
        (TAG_SAMPLES_PER_PIXEL, Val::Short(vec![samples])),
        (TAG_PLANAR_CONFIGURATION, Val::Short(vec![1])),
        (TAG_TILE_WIDTH, Val::Long(vec![tile])),
        (TAG_TILE_LENGTH, Val::Long(vec![tile])),
    ]
}

/// The usual entries of a stripped image (one strip).
pub fn strip_entries(
    width: u32,
    height: u32,
    compression: u16,
    photometric: u16,
    samples: u16,
) -> Vec<(u16, Val)> {
    vec![
        (TAG_IMAGE_WIDTH, Val::Long(vec![width])),
        (TAG_IMAGE_LENGTH, Val::Long(vec![height])),
        (TAG_BITS_PER_SAMPLE, Val::Short(vec![8; samples as usize])),
        (TAG_COMPRESSION, Val::Short(vec![compression])),
        (TAG_PHOTOMETRIC, Val::Short(vec![photometric])),
        (TAG_SAMPLES_PER_PIXEL, Val::Short(vec![samples])),
        (TAG_ROWS_PER_STRIP, Val::Long(vec![height])),
    ]
}

/// JPEG tiles of an RGB image with shared tables: (JPEGTables, tiles).
pub fn jpeg_tiles(
    image: &Pixels,
    tile: u32,
    rgb_components: bool,
) -> (Vec<u8>, Vec<Option<Vec<u8>>>) {
    let mut tables = Vec::new();
    let mut tiles = Vec::new();
    for row in 0..image.height.div_ceil(tile) {
        for column in 0..image.width.div_ceil(tile) {
            let data = tile_of(image, column, row, tile, tile, 1);
            let jpeg = encode_jpeg(&data, tile, tile, rgb_components);
            let (t, abbreviated) = split_tables(&jpeg);
            tables = t;
            tiles.push(Some(abbreviated));
        }
    }
    (tables, tiles)
}

/// Mean absolute difference of two equal-length sample buffers.
pub fn mean_abs_diff(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len(), "buffers differ in length");
    let total: u64 = a
        .iter()
        .zip(b)
        .map(|(x, y)| u64::from(x.abs_diff(*y)))
        .sum();
    total as f64 / a.len().max(1) as f64
}

/// Halves an image (2x2 average), for pyramid levels.
pub fn halve(image: &Pixels) -> Pixels {
    let (w, h) = (image.width / 2, image.height / 2);
    let s = usize::from(image.samples);
    let mut data = Vec::with_capacity(w as usize * h as usize * s);
    for y in 0..h as usize {
        for x in 0..w as usize {
            for c in 0..s {
                let at = |xx: usize, yy: usize| {
                    u32::from(image.data[(yy * image.width as usize + xx) * s + c])
                };
                let v = (at(2 * x, 2 * y)
                    + at(2 * x + 1, 2 * y)
                    + at(2 * x, 2 * y + 1)
                    + at(2 * x + 1, 2 * y + 1))
                    / 4;
                data.push(v as u8);
            }
        }
    }
    Pixels {
        width: w,
        height: h,
        samples: image.samples,
        data,
    }
}

// ------------------------------------------------------------------------------------------
// Hamamatsu NDPI
// ------------------------------------------------------------------------------------------

/// One NDPI directory: its entries and its one strip (a complete JPEG).
#[derive(Clone, Debug)]
pub struct NdpiIfd {
    pub entries: Vec<(u16, Val)>,
    pub strip: Vec<u8>,
}

/// A file made of a header at offset 0 and a body at `base`, zeros in between, without holding
/// the zeros: an NDPI file past 4 GiB with no such file anywhere.
pub struct SparseSource {
    pub head: Vec<u8>,
    pub base: u64,
    pub body: Vec<u8>,
}

impl SparseSource {
    /// The whole file, when it is small (`base` just after the header).
    pub fn to_vec(&self) -> Vec<u8> {
        let mut out = self.head.clone();
        out.resize(self.base as usize, 0);
        out.extend_from_slice(&self.body);
        out
    }
}

impl super::source::SlideSource for SparseSource {
    fn size(&self) -> u64 {
        self.base + self.body.len() as u64
    }
    fn read_at(&self, offset: u64, length: usize) -> std::io::Result<Vec<u8>> {
        super::source::check_range(self.size(), offset, length)?;
        let mut out = vec![0u8; length];
        for (at, piece) in [(0u64, &self.head), (self.base, &self.body)] {
            let start = offset.max(at);
            let end = (offset + length as u64).min(at + piece.len() as u64);
            if start < end {
                out[(start - offset) as usize..(end - offset) as usize]
                    .copy_from_slice(&piece[(start - at) as usize..(end - at) as usize]);
            }
        }
        Ok(out)
    }
}

/// Writes NDPI directories the way NDPI files are laid out: little-endian classic TIFF entries,
/// an 8-byte first-directory offset in the header, 8-byte next-directory offsets, then the high
/// 32 bits of each entry's value or offset. Everything but the 12-byte header goes at `base`
/// (at least 12), so offsets can pass 4 GiB. Each directory gets StripOffsets/StripByteCounts.
pub fn write_ndpi(ifds: &[NdpiIfd], base: u64) -> SparseSource {
    assert!(base >= 12);
    let w = TiffWriter {
        big: false,
        little: true,
        out: Vec::new(),
    };
    let mut body: Vec<u8> = Vec::new();
    let mut head = b"II*\0".to_vec();
    head.extend_from_slice(&[0; 8]);
    let mut previous_pointer: Option<usize> = None; // in body
    for ifd in ifds {
        if body.len() % 2 == 1 {
            body.push(0);
        }
        let strip_at = base + body.len() as u64;
        body.extend_from_slice(&ifd.strip);
        let mut entries: Vec<(u16, u16, u64, Vec<u8>)> = ifd
            .entries
            .iter()
            .map(|(tag, value)| {
                let (kind, count, bytes) = w.encode(value);
                (*tag, kind, count, bytes)
            })
            .collect();
        // StripOffsets as one LONG (its high word in the extension), StripByteCounts one LONG
        entries.push((TAG_STRIP_OFFSETS, 4, 1, strip_at.to_le_bytes().to_vec()));
        entries.push((
            TAG_STRIP_BYTE_COUNTS,
            4,
            1,
            (ifd.strip.len() as u32).to_le_bytes().to_vec(),
        ));
        entries.sort_by_key(|e| e.0);
        // values first
        let mut fields: Vec<(u32, u32)> = Vec::new(); // (low, high)
        for (tag, kind, _, bytes) in &entries {
            if *tag == TAG_STRIP_OFFSETS {
                fields.push((strip_at as u32, (strip_at >> 32) as u32));
            } else if bytes.len() <= 4 && *kind != 2 {
                let mut field = bytes.clone();
                field.resize(4, 0);
                fields.push((u32::from_le_bytes(field.try_into().unwrap()), 0));
            } else {
                if body.len() % 2 == 1 {
                    body.push(0);
                }
                let at = base + body.len() as u64;
                body.extend_from_slice(bytes);
                fields.push((at as u32, (at >> 32) as u32));
            }
        }
        if body.len() % 2 == 1 {
            body.push(0);
        }
        let ifd_at = base + body.len() as u64;
        match previous_pointer {
            None => head[4..12].copy_from_slice(&ifd_at.to_le_bytes()),
            Some(at) => body[at..at + 8].copy_from_slice(&ifd_at.to_le_bytes()),
        }
        body.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for ((tag, kind, count, _), (low, _)) in entries.iter().zip(&fields) {
            body.extend_from_slice(&tag.to_le_bytes());
            body.extend_from_slice(&kind.to_le_bytes());
            body.extend_from_slice(&(*count as u32).to_le_bytes());
            body.extend_from_slice(&low.to_le_bytes());
        }
        previous_pointer = Some(body.len());
        body.extend_from_slice(&[0; 8]);
        for (_, high) in &fields {
            body.extend_from_slice(&high.to_le_bytes());
        }
    }
    SparseSource { head, base, body }
}

/// Encodes 8-bit samples (`samples` 1 or 3) as a baseline JPEG with a restart marker every
/// `restart` MCUs (0: none); `subsampled` codes colour 4:2:0, else 4:4:4.
pub fn encode_jpeg_restart(
    data: &[u8],
    width: u32,
    height: u32,
    samples: u16,
    subsampled: bool,
    restart: u16,
) -> Vec<u8> {
    use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
    let mut out = Vec::new();
    let mut encoder = Encoder::new(&mut out, 90);
    if restart > 0 {
        encoder.set_restart_interval(restart);
    }
    let color = if samples == 1 {
        ColorType::Luma
    } else {
        encoder.set_sampling_factor(if subsampled {
            SamplingFactor::R_4_2_0
        } else {
            SamplingFactor::R_4_4_4
        });
        ColorType::Rgb
    };
    encoder
        .encode(data, width as u16, height as u16, color)
        .expect("jpeg encode");
    out
}

/// Where each restart interval of a JPEG starts (the first right after the SOS segment), as
/// NDPI's McuStarts tag records them.
pub fn restart_interval_starts(jpeg: &[u8]) -> Vec<u32> {
    let (_, sos) = segments(jpeg);
    let length = u16::from_be_bytes([jpeg[sos + 2], jpeg[sos + 3]]) as usize;
    let first = sos + 2 + length;
    let mut starts = vec![first as u32];
    for at in first..jpeg.len() - 1 {
        if jpeg[at] == 0xFF && (0xD0..=0xD7).contains(&jpeg[at + 1]) {
            starts.push(at as u32 + 2);
        }
    }
    starts
}
