//! Hamamatsu NDPI: each pyramid level is one baseline JPEG, cut into tiles here without
//! recompressing it.
//!
//! An NDPI file is a little-endian classic TIFF with 64-bit offsets bolted on (read by
//! [`super::tiff`], see its notes). Every directory holds one image as a single strip, a complete
//! JPEG (SOI ... EOI). Directories whose source lens (tag 65421) is positive are pyramid levels
//! (focal plane, tag 65424, 0 only; other focal planes are left out), -1 is the macro (overview)
//! image and -2 the focus map (left out). The levels' JPEGs are written with restart markers: the
//! restart interval spans a fixed number of MCUs within one MCU row, and tag 65426 (with the high
//! words in 65432) records where each interval's entropy-coded data starts, relative to the strip.
//!
//! A tile is a rectangle of whole restart intervals: `per_tile_x` intervals across and
//! `per_tile_y` MCU rows down. Its JPEG is the level's own header with the frame size (SOF)
//! changed to the tile's, then the intervals in the tile's raster order, separated by restart
//! markers numbered afresh, then EOI. That is a valid baseline JPEG because each interval starts
//! byte-aligned with its DC predictors reset, so its coded bits don't depend on what came before.
//! The tile size aims at about 512 x 512. Tiles in the last column or row that reach past the
//! level are completed with padding intervals of flat (all-zero coefficient) MCUs coded with the
//! level's own Huffman tables; when those tables can't code such an MCU, tiles are one interval
//! by one MCU row, the grid the file itself has (no padding needed).
//!
//! When the recorded interval starts are missing or don't point at restart markers, the strip is
//! scanned once for its restart markers, on the first tile read. A level whose JPEG has no
//! restart markers, or whose intervals don't divide its MCU rows evenly, is decoded whole (only
//! when it is at most [`DECODE_LIMIT_PIXELS`]; such levels are the small ones) and served as
//! 512 x 512 tiles of raw 8-bit samples (Explicit VR Little Endian; `--raw-encoding` can then
//! compress them losslessly). Larger levels of that kind are left out with the reason.

use std::sync::{Arc, OnceLock};

use super::codec::{self, jpeg_info, JpegInfo, TS_EXPLICIT_VR_LITTLE_ENDIAN};
use super::source::SlideSource;
use super::tiff::{
    Ifd, TiffFile, TiffImage, COMPRESSION_JPEG, COMPRESSION_NONE, TAG_DATE_TIME, TAG_IMAGE_LENGTH,
    TAG_IMAGE_WIDTH, TAG_MAKE, TAG_MODEL, TAG_SOFTWARE, TAG_STRIP_BYTE_COUNTS, TAG_STRIP_OFFSETS,
};
use super::{jpeg_pixel_format, SlideError, SlideLevel, SlidePixelFormat, SlideVendorInfo};
use crate::dicom_io::WsiExtraKind;

/// Objective magnification of the scan; -1 marks the macro image, -2 the focus map.
pub const TAG_SOURCE_LENS: u16 = 65421;
pub const TAG_X_OFFSET_FROM_SLIDE_CENTRE: u16 = 65422;
pub const TAG_Y_OFFSET_FROM_SLIDE_CENTRE: u16 = 65423;
/// Focal plane (z offset); 0 is the plane in focus.
pub const TAG_FOCAL_PLANE: u16 = 65424;
/// Start of each restart interval's entropy-coded data, relative to the strip (low 32 bits).
pub const TAG_MCU_STARTS: u16 = 65426;
pub const TAG_REFERENCE: u16 = 65427;
/// High 32 bits of [`TAG_MCU_STARTS`].
pub const TAG_MCU_STARTS_HIGH: u16 = 65432;
pub const TAG_SCANNER_SERIAL: u16 = 65442;
/// `key=value` lines (CR LF separated) of scanner properties.
pub const TAG_PROPERTY_MAP: u16 = 65449;

/// Largest level decoded whole when it can't be cut at restart markers (64 Mi pixels).
pub const DECODE_LIMIT_PIXELS: u64 = 64 * 1024 * 1024;
/// Largest strip read whole for that.
const DECODE_LIMIT_BYTES: u64 = 256 * 1024 * 1024;
/// Tile edge aimed at.
const TARGET_TILE: u32 = 512;
/// Tallest tile made of MCU rows.
const MAX_TILE_HEIGHT: u32 = 1024;
/// Tile edge of decoded levels.
const DECODED_TILE: u32 = 512;
/// Most bytes of a JPEG header (markers up to the scan) read.
const MAX_HEADER_BYTES: u64 = 1024 * 1024;
/// Chunk size of the restart marker scan.
const SCAN_CHUNK: usize = 8 * 1024 * 1024;
/// Most bytes of the level's JPEG read for one tile (a tile's run of intervals).
const MAX_SPAN_BYTES: u64 = 256 * 1024 * 1024;
/// Most tiles in one level (as many offsets as a TIFF directory can list).
const MAX_TILES: u64 = 16 * 1024 * 1024;
/// Most restart intervals in one level (the interval starts are kept in memory).
const MAX_INTERVALS: u64 = 64 * 1024 * 1024;

/// What the NDPI builder found.
pub(crate) struct NdpiParts {
    pub levels: Vec<SlideLevel>,
    /// (kind, top-level directory, image).
    pub extras: Vec<(WsiExtraKind, usize, TiffImage)>,
    pub skipped: Vec<(usize, String)>,
    pub vendor: SlideVendorInfo,
}

/// One level whose tiles are cut from (or decoded from) a single JPEG strip.
#[derive(Debug)]
pub struct StripLevel {
    /// Where the JPEG is in the file and its length.
    pub strip_offset: u64,
    pub strip_length: u64,
    /// The level's size (the JPEG's frame size, or the TIFF's when the frame header says 0).
    pub width: u32,
    pub height: u32,
    pub tile_width: u32,
    pub tile_height: u32,
    cut: Cut,
}

#[derive(Debug)]
enum Cut {
    Intervals(Intervals),
    Decoded(Decoded),
}

#[derive(Debug)]
struct Intervals {
    /// The level's header up to and including SOS, with the frame size set to the tile's.
    tile_header: Vec<u8>,
    /// Length of the header in the file (where the first interval starts).
    header_length: u64,
    intervals_per_row: u32,
    mcu_rows: u32,
    per_tile_x: u32,
    per_tile_y: u32,
    /// One padding interval (flat MCUs), when the tables can code it.
    padding: Option<Vec<u8>>,
    /// The interval starts from the file's tags, checked; `None` when they need a scan.
    recorded: Option<Vec<u64>>,
    scanned: OnceLock<Result<Vec<u64>, SlideError>>,
}

/// A decoded level's samples and samples per pixel.
type DecodedPixels = Arc<(Vec<u8>, usize)>;

#[derive(Debug)]
struct Decoded {
    /// The JPEG's frame size to write over a frame header that says 0, when it does.
    patch_size: Option<(u16, u16)>,
    /// Decoded samples and samples per pixel, on first use.
    pixels: OnceLock<Result<DecodedPixels, SlideError>>,
}

impl StripLevel {
    pub fn tiles_across(&self) -> u32 {
        self.width.div_ceil(self.tile_width)
    }

    pub fn tiles_down(&self) -> u32 {
        self.height.div_ceil(self.tile_height)
    }

    /// Whether tiles are cut from the JPEG without decoding it (else decoded once, served raw).
    pub fn is_cut(&self) -> bool {
        matches!(self.cut, Cut::Intervals(_))
    }

    /// Tile (`column`, `row`) as a DICOM frame: a complete baseline JPEG of the tile size, or
    /// raw interleaved 8-bit samples for a decoded level.
    pub fn read_tile(
        &self,
        source: &dyn SlideSource,
        column: u32,
        row: u32,
    ) -> Result<Vec<u8>, SlideError> {
        if column >= self.tiles_across() || row >= self.tiles_down() {
            return Err(SlideError::OutOfRange(format!(
                "tile ({column}, {row}) is outside the {} x {} grid",
                self.tiles_across(),
                self.tiles_down()
            )));
        }
        match &self.cut {
            Cut::Intervals(cut) => self.cut_tile(cut, source, column, row),
            Cut::Decoded(decoded) => self.decoded_tile(decoded, source, column, row),
        }
    }

    fn read(&self, source: &dyn SlideSource, at: u64, length: u64) -> Result<Vec<u8>, SlideError> {
        source
            .read_at(self.strip_offset + at, length as usize)
            .map_err(|error| SlideError::Io(format!("reading the level's JPEG: {error}")))
    }

    fn starts<'a>(
        &self,
        cut: &'a Intervals,
        source: &dyn SlideSource,
    ) -> Result<&'a [u64], SlideError> {
        if let Some(recorded) = &cut.recorded {
            return Ok(recorded);
        }
        cut.scanned
            .get_or_init(|| self.scan_restart_markers(cut, source))
            .as_deref()
            .map_err(Clone::clone)
    }

    /// Finds every interval start by reading the strip for its restart markers.
    fn scan_restart_markers(
        &self,
        cut: &Intervals,
        source: &dyn SlideSource,
    ) -> Result<Vec<u64>, SlideError> {
        // bounded by MAX_INTERVALS when the level was set up
        let expected = cut.intervals_per_row as usize * cut.mcu_rows as usize;
        let mut starts = Vec::with_capacity(expected.min(1 << 20));
        starts.push(cut.header_length);
        let mut at = cut.header_length;
        let mut previous_ff = false;
        while at < self.strip_length {
            let length = (self.strip_length - at).min(SCAN_CHUNK as u64);
            let chunk = self.read(source, at, length)?;
            for (index, &byte) in chunk.iter().enumerate() {
                if previous_ff && (0xD0..=0xD7).contains(&byte) {
                    if starts.len() >= expected {
                        return Err(SlideError::Format(format!(
                            "the level's JPEG has more than the {expected} restart intervals expected"
                        )));
                    }
                    starts.push(at + index as u64 + 1);
                }
                previous_ff = byte == 0xFF;
            }
            at += length;
        }
        if starts.len() != expected {
            return Err(SlideError::Format(format!(
                "the level's JPEG has {} restart intervals, {expected} expected",
                starts.len()
            )));
        }
        Ok(starts)
    }

    fn cut_tile(
        &self,
        cut: &Intervals,
        source: &dyn SlideSource,
        column: u32,
        row: u32,
    ) -> Result<Vec<u8>, SlideError> {
        let starts = self.starts(cut, source)?;
        let count = starts.len();
        let mut out = cut.tile_header.clone();
        let mut written = 0u32;
        let mut push = |out: &mut Vec<u8>, data: &[u8]| {
            if written > 0 {
                out.extend_from_slice(&[0xFF, 0xD0 + ((written - 1) % 8) as u8]);
            }
            out.extend_from_slice(data);
            written += 1;
        };
        for y in 0..cut.per_tile_y {
            let mcu_row = row * cut.per_tile_y + y;
            let first = column * cut.per_tile_x;
            let real = if mcu_row < cut.mcu_rows {
                cut.per_tile_x
                    .min(cut.intervals_per_row.saturating_sub(first))
            } else {
                0
            };
            if real > 0 {
                let index = mcu_row as usize * cut.intervals_per_row as usize + first as usize;
                let last = index + real as usize; // one past
                let span_start = starts[index];
                let span_end = if last < count {
                    starts[last]
                } else {
                    self.strip_length
                };
                if span_end <= span_start {
                    return Err(SlideError::Format(
                        "the level's restart interval starts are out of order".into(),
                    ));
                }
                if span_end - span_start > MAX_SPAN_BYTES {
                    return Err(SlideError::Format(format!(
                        "a tile of the level's JPEG claims {} bytes",
                        span_end - span_start
                    )));
                }
                let span = self.read(source, span_start, span_end - span_start)?;
                for interval in index..last {
                    let from = (starts[interval] - span_start) as usize;
                    let to = if interval + 1 < count {
                        let marker = (starts[interval + 1] - span_start) as usize;
                        let ok = marker >= from + 2
                            && span[marker - 2] == 0xFF
                            && (0xD0..=0xD7).contains(&span[marker - 1]);
                        if !ok {
                            return Err(SlideError::Format(format!(
                                "no restart marker before interval {} of the level's JPEG",
                                interval + 1
                            )));
                        }
                        marker - 2
                    } else if span.ends_with(&[0xFF, 0xD9]) {
                        span.len() - 2
                    } else {
                        span.len()
                    };
                    push(&mut out, &span[from..to]);
                }
            }
            for _ in real..cut.per_tile_x {
                let padding = cut.padding.as_deref().ok_or_else(|| {
                    SlideError::Format("a tile reaches past the level without padding".into())
                })?;
                push(&mut out, padding);
            }
        }
        out.extend_from_slice(&[0xFF, 0xD9]);
        Ok(out)
    }

    fn decoded_tile(
        &self,
        decoded: &Decoded,
        source: &dyn SlideSource,
        column: u32,
        row: u32,
    ) -> Result<Vec<u8>, SlideError> {
        let pixels = decoded
            .pixels
            .get_or_init(|| {
                let mut stream = self.read(source, 0, self.strip_length)?;
                if let Some((width, height)) = decoded.patch_size {
                    set_frame_size(&mut stream, width, height)?;
                }
                let (pixels, spp, width, height) = codec::decode_jpeg_pixels(&stream, false)?;
                if u32::from(width) < self.width || u32::from(height) < self.height {
                    return Err(SlideError::Format(format!(
                        "the level's JPEG decodes to {width} x {height}, not {} x {}",
                        self.width, self.height
                    )));
                }
                // keep the level's own size
                let spp = usize::from(spp);
                let (w, lw, lh) = (
                    usize::from(width),
                    self.width as usize,
                    self.height as usize,
                );
                let pixels = if w == lw {
                    pixels
                } else {
                    let mut cropped = Vec::with_capacity(lw * lh * spp);
                    for y in 0..lh {
                        cropped.extend_from_slice(&pixels[y * w * spp..(y * w + lw) * spp]);
                    }
                    cropped
                };
                Ok(Arc::new((pixels, spp)))
            })
            .clone()?;
        let (data, spp) = (&pixels.0, pixels.1);
        let (tw, th) = (self.tile_width as usize, self.tile_height as usize);
        let fill = if spp == 3 { 255 } else { 0 };
        let mut out = vec![fill; tw * th * spp];
        let (x0, y0) = (column as usize * tw, row as usize * th);
        let (width, height) = (self.width as usize, self.height as usize);
        let copy = tw.min(width - x0) * spp;
        for y in 0..th.min(height - y0) {
            let src = ((y0 + y) * width + x0) * spp;
            out[y * tw * spp..y * tw * spp + copy].copy_from_slice(&data[src..src + copy]);
        }
        Ok(out)
    }
}

// ------------------------------------------------------------------------------------------
// JPEG header
// ------------------------------------------------------------------------------------------

/// One DHT table: class (0 DC, 1 AC), id, code counts per length, symbols.
#[derive(Debug)]
struct HuffmanTable {
    key: (u8, u8),
    bits: [u8; 16],
    values: Vec<u8>,
}

/// What a level's JPEG header says, for cutting it.
#[derive(Debug)]
struct Header {
    /// SOI up to and including the SOS segment.
    bytes: Vec<u8>,
    info: JpegInfo,
    /// Position of the SOF marker in `bytes`.
    sof_at: usize,
    /// DRI value (MCUs per restart interval), 0 when there is none.
    restart_interval: u32,
    tables: Vec<HuffmanTable>,
    /// Scan components: (component id, DC table, AC table).
    scan: Vec<(u8, u8, u8)>,
}

fn parse_header(bytes: &[u8]) -> Option<Header> {
    if bytes.get(0..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut pos = 2;
    let mut sof_at = None;
    let mut restart_interval = 0;
    let mut tables = Vec::new();
    loop {
        while bytes.get(pos)? == &0xFF && bytes.get(pos + 1)? == &0xFF {
            pos += 1;
        }
        if bytes.get(pos)? != &0xFF {
            return None;
        }
        let marker = *bytes.get(pos + 1)?;
        let length = usize::from(u16::from_be_bytes([
            *bytes.get(pos + 2)?,
            *bytes.get(pos + 3)?,
        ]));
        if length < 2 {
            return None;
        }
        let segment = bytes.get(pos + 4..pos + 2 + length)?;
        match marker {
            0xC0..=0xCF if marker != 0xC4 && marker != 0xC8 && marker != 0xCC => {
                sof_at = Some(pos);
            }
            0xDD => {
                let value = segment.get(0..2)?;
                restart_interval = u32::from(u16::from_be_bytes([value[0], value[1]]));
            }
            0xC4 => {
                let mut at = 0;
                while at + 17 <= segment.len() {
                    let class_id = segment[at];
                    let mut bits = [0u8; 16];
                    bits.copy_from_slice(&segment[at + 1..at + 17]);
                    let total: usize = bits.iter().map(|&b| usize::from(b)).sum();
                    let values = segment.get(at + 17..at + 17 + total)?.to_vec();
                    let key = (class_id >> 4, class_id & 0x0F);
                    tables.retain(|t: &HuffmanTable| t.key != key);
                    tables.push(HuffmanTable { key, bits, values });
                    at += 17 + total;
                }
            }
            0xDA => {
                let count = usize::from(*segment.first()?);
                let mut scan = Vec::with_capacity(count);
                for index in 0..count {
                    let c = segment.get(1 + index * 2..3 + index * 2)?;
                    scan.push((c[0], c[1] >> 4, c[1] & 0x0F));
                }
                let end = pos + 2 + length;
                let bytes = bytes[..end].to_vec();
                let info = jpeg_info(&bytes)?;
                return Some(Header {
                    bytes,
                    info,
                    sof_at: sof_at?,
                    restart_interval,
                    tables,
                    scan,
                });
            }
            _ => {}
        }
        pos += 2 + length;
    }
}

/// Writes `width` x `height` into a JPEG stream's frame header.
fn set_frame_size(stream: &mut [u8], width: u16, height: u16) -> Result<(), SlideError> {
    let header = parse_header(stream)
        .ok_or_else(|| SlideError::Format("the level's JPEG has no readable header".into()))?;
    let at = header.sof_at + 5;
    let size = stream
        .get_mut(at..at + 4)
        .ok_or_else(|| SlideError::Format("the level's JPEG frame header is too short".into()))?;
    size[0..2].copy_from_slice(&height.to_be_bytes());
    size[2..4].copy_from_slice(&width.to_be_bytes());
    Ok(())
}

/// The canonical Huffman code of `symbol` in a table: (code, length).
fn huffman_code(bits: &[u8; 16], values: &[u8], symbol: u8) -> Option<(u32, u32)> {
    let mut code = 0u32;
    let mut index = 0usize;
    for (length, &count) in bits.iter().enumerate() {
        for _ in 0..count {
            if *values.get(index)? == symbol {
                return Some((code, length as u32 + 1));
            }
            code += 1;
            index += 1;
        }
        code <<= 1;
    }
    None
}

/// One restart interval of `mcus` flat MCUs (every coefficient 0: DC difference 0, then EOB),
/// byte-aligned and byte-stuffed; `None` when a table can't code it.
fn padding_interval(header: &Header, mcus: u32) -> Option<Vec<u8>> {
    let table = |class: u8, id: u8| {
        header
            .tables
            .iter()
            .find(|t| t.key == (class, id))
            .map(|t| (&t.bits, &t.values))
    };
    let interleaved = header.scan.len() > 1;
    let mut codes = Vec::new();
    for &(component, dc, ac) in &header.scan {
        let (_, h, v) = *header
            .info
            .components
            .iter()
            .find(|(id, _, _)| *id == component)?;
        let blocks = if interleaved {
            u32::from(h) * u32::from(v)
        } else {
            1
        };
        let (dc_bits, dc_values) = table(0, dc)?;
        let (ac_bits, ac_values) = table(1, ac)?;
        let dc_code = huffman_code(dc_bits, dc_values, 0x00)?;
        let eob = huffman_code(ac_bits, ac_values, 0x00)?;
        for _ in 0..blocks {
            codes.push(dc_code);
            codes.push(eob);
        }
    }
    let mut out = Vec::new();
    let (mut acc, mut nbits) = (0u64, 0u32);
    let put = |out: &mut Vec<u8>, byte: u8| {
        out.push(byte);
        if byte == 0xFF {
            out.push(0x00);
        }
    };
    for _ in 0..mcus {
        for &(code, length) in &codes {
            acc = (acc << length) | u64::from(code);
            nbits += length;
            while nbits >= 8 {
                put(&mut out, (acc >> (nbits - 8)) as u8);
                nbits -= 8;
            }
            acc &= (1 << nbits) - 1;
        }
    }
    if nbits > 0 {
        let pad = 8 - nbits;
        put(&mut out, ((acc << pad) | ((1 << pad) - 1)) as u8);
    }
    Some(out)
}

// ------------------------------------------------------------------------------------------
// Builder
// ------------------------------------------------------------------------------------------

fn io(error: std::io::Error) -> SlideError {
    SlideError::Io(error.to_string())
}

/// Reads the JPEG header at the start of a strip.
fn read_header(source: &dyn SlideSource, offset: u64, length: u64) -> Result<Header, SlideError> {
    let mut want = length.min(64 * 1024);
    loop {
        let bytes = source.read_at(offset, want as usize).map_err(io)?;
        if let Some(header) = parse_header(&bytes) {
            return Ok(header);
        }
        if want >= length.min(MAX_HEADER_BYTES) {
            return Err(SlideError::Format(
                "the level's JPEG header is unreadable".into(),
            ));
        }
        want = (want * 4).min(length.min(MAX_HEADER_BYTES));
    }
}

/// Recorded interval starts, when they are consistent and point at restart markers.
fn recorded_starts(
    ifd: &Ifd,
    source: &dyn SlideSource,
    strip_offset: u64,
    strip_length: u64,
    header_length: u64,
    expected: usize,
) -> Option<Vec<u64>> {
    let low = ifd.unsigned_all(TAG_MCU_STARTS)?;
    let high = ifd.unsigned_all(TAG_MCU_STARTS_HIGH);
    if low.len() != expected || high.as_ref().is_some_and(|h| h.len() != expected) {
        return None;
    }
    let starts: Vec<u64> = low
        .iter()
        .enumerate()
        .map(|(i, &l)| (l & 0xFFFF_FFFF) | high.as_ref().map_or(0, |h| h[i] << 32))
        .collect();
    if starts[0] != header_length
        || starts.windows(2).any(|w| w[1] <= w[0].saturating_add(2))
        || *starts.last()? >= strip_length
    {
        return None;
    }
    let marker_before = |start: u64| {
        source
            .read_at(strip_offset + start - 2, 2)
            .is_ok_and(|b| b[0] == 0xFF && (0xD0..=0xD7).contains(&b[1]))
    };
    if starts.len() > 1 && !(marker_before(starts[1]) && marker_before(starts[starts.len() - 1])) {
        return None;
    }
    Some(starts)
}

/// Sets up one level directory: its tile grid and how its tiles are made.
fn strip_level(
    ifd: &Ifd,
    index: usize,
    source: &dyn SlideSource,
) -> Result<SlideLevel, SlideError> {
    let offsets = ifd.unsigned_all(TAG_STRIP_OFFSETS).unwrap_or_default();
    let counts = ifd.unsigned_all(TAG_STRIP_BYTE_COUNTS).unwrap_or_default();
    if offsets.len() != 1 || counts.len() != 1 {
        return Err(SlideError::Format(format!(
            "an NDPI level has {} strips, one expected",
            offsets.len()
        )));
    }
    let (strip_offset, strip_length) = (offsets[0], counts[0]);
    if strip_offset == 0
        || strip_length < 4
        || strip_offset.saturating_add(strip_length) > source.size()
    {
        return Err(SlideError::Format(
            "an NDPI level's JPEG is outside the file".into(),
        ));
    }
    let header = read_header(source, strip_offset, strip_length)?;
    let info = &header.info;
    if info.sof != 0xC0 && info.sof != 0xC1 {
        return Err(SlideError::Unsupported(format!(
            "NDPI levels coded with SOF{} (baseline JPEG expected)",
            info.sof.wrapping_sub(0xC0)
        )));
    }
    let tiff_width = ifd.unsigned(TAG_IMAGE_WIDTH).unwrap_or(0) as u32;
    let tiff_height = ifd.unsigned(TAG_IMAGE_LENGTH).unwrap_or(0) as u32;
    // A frame header may say 0 (or be wrong) when a level is larger than JPEG can say.
    let width = if info.width != 0 {
        u32::from(info.width)
    } else {
        tiff_width
    };
    let height = if info.height != 0 {
        u32::from(info.height)
    } else {
        tiff_height
    };
    if width == 0 || height == 0 {
        return Err(SlideError::Format("an NDPI level has no size".into()));
    }
    let components = info.components.len() as u16;
    let (max_h, max_v) = info.components.iter().fold((1u32, 1u32), |(h, v), c| {
        (h.max(u32::from(c.1)), v.max(u32::from(c.2)))
    });
    let (mcu_width, mcu_height) = if header.scan.len() > 1 {
        (8 * max_h, 8 * max_v)
    } else {
        (8, 8)
    };
    let mcus_per_row = width.div_ceil(mcu_width);
    let mcu_rows = height.div_ceil(mcu_height);
    let restart = header.restart_interval;
    let interleaved_ok = header.scan.len() == components as usize;
    let can_cut = restart > 0
        && restart <= mcus_per_row
        && mcus_per_row % restart == 0
        && restart * mcu_width <= 65535
        && interleaved_ok;
    if can_cut {
        // every interval holds at least one byte of the strip
        let intervals = u64::from(mcus_per_row / restart) * u64::from(mcu_rows);
        if intervals > strip_length || intervals > MAX_INTERVALS {
            return Err(SlideError::Format(format!(
                "an NDPI level of {width} x {height} claims {intervals} restart intervals in a \
                 {strip_length}-byte JPEG"
            )));
        }
    }
    // checked: the size may come from the TIFF tags (a frame header that says 0), and a 32-bit
    // target's usize would wrap
    let tile_count = |tile_width: u32, tile_height: u32| {
        u64::from(width.div_ceil(tile_width))
            .checked_mul(u64::from(height.div_ceil(tile_height)))
            .filter(|&tiles| tiles <= MAX_TILES)
            .and_then(|tiles| usize::try_from(tiles).ok())
            .ok_or_else(|| {
                SlideError::Unsupported(format!(
                    "an NDPI level of {width} x {height} has more tiles than this reader accepts"
                ))
            })
    };
    let image_of = |tiles: usize, tile_width: u32, tile_height: u32, compression: u16| TiffImage {
        path: vec![index],
        width,
        height,
        tile_width,
        tile_height,
        tiled: true,
        offsets: vec![strip_offset; tiles],
        byte_counts: vec![strip_length; tiles],
        compression,
        photometric: if components == 1 { 1 } else { 6 },
        samples_per_pixel: components,
        bits_per_sample: 8,
        planar_separate: false,
        predictor: 1,
        sample_format: 1,
        jpeg_tables: None,
        ycbcr_subsampling: (max_h as u16, max_v as u16),
        new_subfile_type: 0,
        description: ifd.description(),
        icc_profile: ifd.bytes(super::tiff::TAG_ICC_PROFILE).map(<[u8]>::to_vec),
        channel: None,
    };
    if can_cut {
        let intervals_per_row = mcus_per_row / restart;
        let interval_width = restart * mcu_width;
        let padding = padding_interval(&header, restart);
        let (per_tile_x, per_tile_y) = if padding.is_some() {
            let x =
                ((TARGET_TILE + interval_width / 2) / interval_width).clamp(1, intervals_per_row);
            let tile_width = x * interval_width;
            let target_height = tile_width.clamp(mcu_height, MAX_TILE_HEIGHT.max(mcu_height));
            let y = ((target_height + mcu_height / 2) / mcu_height).clamp(1, mcu_rows);
            (x, y)
        } else {
            (1, 1)
        };
        let (tile_width, tile_height) = (per_tile_x * interval_width, per_tile_y * mcu_height);
        if tile_height <= 65535 {
            let tiles = tile_count(tile_width, tile_height)?;
            let mut tile_header = header.bytes.clone();
            let at = header.sof_at + 5;
            let size = tile_header.get_mut(at..at + 4).ok_or_else(|| {
                SlideError::Format("the level's JPEG frame header is too short".into())
            })?;
            size[0..2].copy_from_slice(&(tile_height as u16).to_be_bytes());
            size[2..4].copy_from_slice(&(tile_width as u16).to_be_bytes());
            let header_length = header.bytes.len() as u64;
            let recorded = recorded_starts(
                ifd,
                source,
                strip_offset,
                strip_length,
                header_length,
                intervals_per_row as usize * mcu_rows as usize,
            );
            let pixel_format = jpeg_pixel_format(info, false)?;
            let strip = StripLevel {
                strip_offset,
                strip_length,
                width,
                height,
                tile_width,
                tile_height,
                cut: Cut::Intervals(Intervals {
                    tile_header,
                    header_length,
                    intervals_per_row,
                    mcu_rows,
                    per_tile_x,
                    per_tile_y,
                    padding,
                    recorded,
                    scanned: OnceLock::new(),
                }),
            };
            return Ok(SlideLevel {
                images: vec![image_of(tiles, tile_width, tile_height, COMPRESSION_JPEG)],
                pixel_format,
                sparse: false,
                strip: Some(Arc::new(strip)),
            });
        }
    }
    // Decode whole: small levels only.
    let pixels = u64::from(width) * u64::from(height);
    if pixels > DECODE_LIMIT_PIXELS || strip_length > DECODE_LIMIT_BYTES {
        return Err(SlideError::Unsupported(format!(
            "an NDPI level of {width} x {height} whose JPEG can't be cut at restart markers \
             (restart interval {restart} MCUs, {mcus_per_row} MCUs per row) is too large to decode"
        )));
    }
    if width > 65535 || height > 65535 {
        return Err(SlideError::Unsupported(
            "an NDPI level too large for one JPEG frame to decode".into(),
        ));
    }
    let patch_size = (info.width == 0 || info.height == 0).then_some((width as u16, height as u16));
    let tile = DECODED_TILE.min(width.max(height));
    let strip = StripLevel {
        strip_offset,
        strip_length,
        width,
        height,
        tile_width: tile,
        tile_height: tile,
        cut: Cut::Decoded(Decoded {
            patch_size,
            pixels: OnceLock::new(),
        }),
    };
    let samples = if components == 1 { 1 } else { 3 };
    Ok(SlideLevel {
        images: vec![image_of(
            tile_count(tile, tile)?,
            tile,
            tile,
            COMPRESSION_NONE,
        )],
        pixel_format: SlidePixelFormat {
            transfer_syntax_uid: TS_EXPLICIT_VR_LITTLE_ENDIAN,
            samples_per_pixel: samples,
            photometric_interpretation: if samples == 1 { "MONOCHROME2" } else { "RGB" },
            bits_allocated: 8,
            bits_stored: 8,
            lossy_method: Some("ISO_10918_1"),
        },
        sparse: false,
        strip: Some(Arc::new(strip)),
    })
}

/// The levels, macro image and metadata of an NDPI file.
pub(crate) fn build(tiff: &TiffFile, source: &dyn SlideSource) -> NdpiParts {
    let mut parts = NdpiParts {
        levels: Vec::new(),
        extras: Vec::new(),
        skipped: Vec::new(),
        vendor: SlideVendorInfo::default(),
    };
    for (index, ifd) in tiff.ifds.iter().enumerate() {
        let lens = ifd.float(TAG_SOURCE_LENS).unwrap_or(0.0);
        if lens > 0.0 {
            let plane = match ifd.entries.get(&TAG_FOCAL_PLANE) {
                Some(super::tiff::TiffValue::Signed(v)) => v.first().copied().unwrap_or(0),
                Some(super::tiff::TiffValue::Unsigned(v)) => {
                    v.first().map(|&v| v as i64).unwrap_or(0)
                }
                _ => 0,
            };
            if plane != 0 {
                parts
                    .skipped
                    .push((index, format!("another focal plane (z offset {plane})")));
                continue;
            }
            match strip_level(ifd, index, source) {
                Ok(level) => parts.levels.push(level),
                Err(error) => parts.skipped.push((index, error.to_string())),
            }
        } else if lens == -1.0 {
            match TiffImage::from_ifd(ifd, vec![index]) {
                Ok(mut image) => {
                    // NDPI JPEGs are YCbCr whatever the photometric tag says
                    image.photometric = if image.samples_per_pixel == 1 { 1 } else { 6 };
                    parts.extras.push((WsiExtraKind::Overview, index, image));
                }
                Err(error) => parts.skipped.push((index, error.to_string())),
            }
        } else if lens == -2.0 {
            parts.skipped.push((index, "the focus map".into()));
        } else {
            parts
                .skipped
                .push((index, "not a pyramid level (no source lens)".into()));
        }
    }
    // largest first; one level per size
    parts
        .levels
        .sort_by_key(|level| std::cmp::Reverse((level.width(), level.height())));
    let mut kept: Vec<SlideLevel> = Vec::with_capacity(parts.levels.len());
    for level in parts.levels.drain(..) {
        if kept
            .last()
            .is_some_and(|last| last.width() == level.width() && last.height() == level.height())
        {
            parts.skipped.push((
                level.images[0].path[0],
                "another level has the same size".into(),
            ));
        } else {
            kept.push(level);
        }
    }
    parts.levels = kept;
    let base_ifd = parts.levels.first().map(|level| {
        let index = level.images[0].path[0];
        (
            index,
            tiff.ifds[index].float(TAG_SOURCE_LENS).unwrap_or(0.0),
        )
    });
    // metadata: the base level's directory, else the first
    let ifd = &tiff.ifds[base_ifd.map_or(0, |(i, _)| i)];
    let vendor = &mut parts.vendor;
    vendor.vendor = ifd
        .ascii(TAG_MAKE)
        .filter(|s| !s.trim().is_empty())
        .or(Some("Hamamatsu".into()));
    vendor.scanner = ifd.ascii(TAG_MODEL).filter(|s| !s.trim().is_empty());
    vendor.software = ifd.ascii(TAG_SOFTWARE).filter(|s| !s.trim().is_empty());
    vendor.scanner_serial = ifd
        .ascii(TAG_SCANNER_SERIAL)
        .filter(|s| !s.trim().is_empty());
    vendor.acquisition_datetime = ifd.ascii(TAG_DATE_TIME).and_then(|text| {
        let digits: String = text.chars().filter(char::is_ascii_digit).collect();
        (digits.len() == 14).then_some(digits)
    });
    if let Some((x, y)) = super::formats::tiff_resolution_mpp(ifd) {
        vendor.mpp_x = Some(x);
        vendor.mpp_y = Some(y);
    }
    vendor.objective_power = base_ifd.map(|(_, lens)| lens);
    let mut properties = Vec::new();
    if let Some((_, lens)) = base_ifd {
        properties.push(("SourceLens".to_string(), super::convert::format_ds(lens)));
    }
    for (tag, name) in [
        (TAG_X_OFFSET_FROM_SLIDE_CENTRE, "XOffsetFromSlideCentre"),
        (TAG_Y_OFFSET_FROM_SLIDE_CENTRE, "YOffsetFromSlideCentre"),
    ] {
        let value = match ifd.entries.get(&tag) {
            Some(super::tiff::TiffValue::Signed(v)) => v.first().map(i64::to_string),
            Some(super::tiff::TiffValue::Unsigned(v)) => v.first().map(u64::to_string),
            _ => None,
        };
        if let Some(value) = value {
            properties.push((name.to_string(), value));
        }
    }
    if let Some(reference) = ifd.ascii(TAG_REFERENCE).filter(|s| !s.trim().is_empty()) {
        properties.push(("Reference".to_string(), reference));
    }
    if let Some(serial) = &vendor.scanner_serial {
        properties.push(("ScannerSerialNumber".to_string(), serial.clone()));
    }
    if let Some(map) = ifd.ascii(TAG_PROPERTY_MAP) {
        for line in map.split(['\r', '\n']) {
            if let Some((key, value)) = line.split_once('=') {
                let (key, value) = (key.trim(), value.trim());
                if !key.is_empty() && !value.is_empty() {
                    properties.push((key.to_string(), value.to_string()));
                }
            }
        }
    }
    vendor.properties = properties;
    parts
}

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn huffman_codes_are_canonical() {
        // standard luminance DC table: symbol 0 has the 2-bit code 00, 1 is 010
        let bits = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
        let values = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
        assert_eq!(huffman_code(&bits, &values, 0), Some((0b00, 2)));
        assert_eq!(huffman_code(&bits, &values, 1), Some((0b010, 3)));
        assert_eq!(huffman_code(&bits, &values, 6), Some((0b1110, 4)));
        assert_eq!(huffman_code(&bits, &values, 12), None);
    }
}
