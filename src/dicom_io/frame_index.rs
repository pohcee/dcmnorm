//! `index_frames`: where every frame's bytes are in a Part 10 source, without reading the pixel
//! data - the random-access map a viewer decodes single frames of a (possibly multi-gigabyte)
//! file from.
//!
//! Native Pixel Data is arithmetic. Encapsulated Pixel Data is located from the Extended Offset
//! Table, else a Basic Offset Table that passes validation, else a scan of the fragment item
//! headers through bounded windowed reads. Neither offset table mode enumerates the fragments
//! (beyond the last frame's), so neither reads more than a few small ranges of the value.
//!
//! The header (everything before Pixel Data) is parsed once, and the per-frame rescale and
//! default window values come from it.

use std::io::{BufReader, Read, Seek, SeekFrom};

use dcmnorm_core::Tag;
use dcmnorm_dictionary::tags;
use dcmnorm_encoding::transfer_syntax::{Endianness, TransferSyntaxIndex};
use dcmnorm_object::{
    DefaultDicomObject, DeferredValueLocation, FileMetaTable, OpenFileOptions, ReadPreamble,
};
use dcmnorm_transcode::TransferSyntaxRegistry;

use super::render::{resolve_default_window, resolve_grayscale_invert, resolve_rescale};
use super::types::ReadError;

/// How `index_frames` reads the source.
#[derive(Clone, Debug)]
pub struct IndexFramesOptions {
    /// Bytes per windowed read of the fragment scan.
    pub window: usize,
    /// Trust the Extended / Basic Offset Table when they validate. `false` always scans (the
    /// recovery path when a span from an offset table turned out wrong).
    pub use_offset_tables: bool,
}

impl Default for IndexFramesOptions {
    fn default() -> Self {
        Self {
            window: 4 * 1024 * 1024,
            use_offset_tables: true,
        }
    }
}

/// Where the spans came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameIndexMethod {
    Native,
    Eot,
    Bot,
    Scan,
}

/// The pixel layout a decoder needs, from the header.
#[derive(Clone, Debug, PartialEq)]
pub struct PixelFacts {
    pub transfer_syntax_uid: String,
    pub rows: u16,
    pub columns: u16,
    pub samples_per_pixel: u16,
    pub bits_allocated: u16,
    pub bits_stored: u16,
    pub high_bit: u16,
    pub pixel_representation: u16,
    pub photometric_interpretation: String,
    pub planar_configuration: u16,
    pub number_of_frames: u32,
    pub encapsulated: bool,
    pub has_icc_profile: bool,
    pub has_modality_lut_sequence: bool,
}

/// Per-frame grey values: one entry per frame; NaN for an absent window.
#[derive(Clone, Debug, PartialEq)]
pub struct FrameValues {
    pub slope: Vec<f64>,
    pub intercept: Vec<f64>,
    pub window_center: Vec<f64>,
    pub window_width: Vec<f64>,
    pub invert: bool,
}

/// The frame map of one source. Offsets are absolute byte offsets into the source.
#[derive(Clone, Debug, PartialEq)]
pub struct FrameIndex {
    /// `None`: no Pixel Data.
    pub pixel: Option<PixelFacts>,
    /// Offset of the (7FE0,0010) element header.
    pub pixel_data_offset: Option<u64>,
    /// First byte of Pixel Data's value (for encapsulated data, the BOT item).
    pub value_offset: u64,
    /// Native: the declared length. Encapsulated: through the end of the sequence delimiter item
    /// (to the end of the source when it has none).
    pub value_length: u64,
    /// `false`: the source ends inside Pixel Data.
    pub complete: bool,
    pub method: Option<FrameIndexMethod>,
    /// `(offset, length)` per frame. Native: the frame's raw bytes. Encapsulated: from the first
    /// fragment's item tag through the end of its last fragment's value.
    pub spans: Option<Vec<(u64, u64)>>,
    /// Encapsulated fragments, excluding the BOT item; 0 native. The scan counts every one;
    /// the offset table modes, which don't walk the fragments, count one per frame plus the
    /// last frame's extra fragments.
    pub fragments: u32,
    /// Why `spans` is `None`: `"bitpacked"`, `"fragments_ambiguous"` or `"no_pixel_data"`.
    pub unsupported: Option<&'static str>,
    /// Grey only (`SamplesPerPixel` 1).
    pub values: Option<FrameValues>,
    /// The source bytes `[0, pixel_data_offset)`; empty without Pixel Data.
    pub header: Vec<u8>,
}

const ITEM: Tag = Tag(0xFFFE, 0xE000);
const SEQUENCE_DELIMITER: Tag = Tag(0xFFFE, 0xE0DD);
/// The refill after a fragment longer than the window: its successor's header is all we need.
const SMALL_REFILL: usize = 64 * 1024;

fn io_error(source: std::io::Error, context: &'static str) -> ReadError {
    ReadError::Io { source, context }
}

/// Index every frame of the Part 10 `source` (read from its start). A source with no File Meta,
/// or a deflated one, is an error: callers read those whole. Pixel Data itself is never read,
/// only item headers (and, for the scan, each fragment's first 8 bytes).
pub fn index_frames<R: Read + Seek + ?Sized>(
    source: &mut R,
    options: &IndexFramesOptions,
) -> Result<FrameIndex, ReadError> {
    let size = source
        .seek(SeekFrom::End(0))
        .map_err(|e| io_error(e, "reading source length"))?;
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| io_error(e, "seeking to source start"))?;

    let parsed = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader_deferring(BufReader::new(&mut *source), None, &|_| false, false, true)?;
    let Some((object, deferred)) = parsed else {
        // Only a dataset-compressed (deflated) transfer syntax gets here.
        source
            .seek(SeekFrom::Start(0))
            .map_err(|e| io_error(e, "seeking to source start"))?;
        let uid = FileMetaTable::read_from(BufReader::new(&mut *source))?
            .map(|meta| meta.transfer_syntax().trim_end_matches('\0').to_owned())
            .unwrap_or_default();
        return Err(ReadError::UnsupportedTransferSyntax { uid });
    };

    let Some(location) = deferred.value(tags::PIXEL_DATA) else {
        return Ok(FrameIndex {
            pixel: None,
            pixel_data_offset: None,
            value_offset: 0,
            value_length: 0,
            complete: true,
            method: None,
            spans: None,
            fragments: 0,
            unsupported: Some("no_pixel_data"),
            values: None,
            header: Vec::new(),
        });
    };

    let uid = object
        .meta()
        .transfer_syntax()
        .trim_end_matches('\0')
        .to_owned();
    let ts = TransferSyntaxRegistry
        .get(&uid)
        .ok_or_else(|| ReadError::UnsupportedTransferSyntax { uid: uid.clone() })?;
    let encapsulated = ts.is_encapsulated_pixel_data();
    let big_endian = ts.endianness() == Endianness::Big;
    let header_len = if ts.explicit_vr() { 12 } else { 8 };
    let value_offset = location.offset;
    let pixel_data_offset =
        value_offset
            .checked_sub(header_len)
            .ok_or(ReadError::UnexpectedToken {
                context: "locating the Pixel Data element header",
            })?;

    // The header, plus the Pixel Data tag to confirm the offset, in one read.
    let mut header = read_at(source, 0, pixel_data_offset as usize + 4)?;
    let expected_tag: [u8; 4] = if big_endian {
        [0x7F, 0xE0, 0x00, 0x10]
    } else {
        [0xE0, 0x7F, 0x10, 0x00]
    };
    if header.len() != pixel_data_offset as usize + 4
        || header[pixel_data_offset as usize..] != expected_tag
    {
        return Err(ReadError::UnexpectedToken {
            context: "locating the Pixel Data element header",
        });
    }
    header.truncate(pixel_data_offset as usize);

    let pixel = pixel_facts(&object, uid, encapsulated);
    let frames = pixel.number_of_frames.max(1) as usize;
    let values = (pixel.samples_per_pixel == 1).then(|| frame_values(&object, &pixel, frames));

    let mut index = FrameIndex {
        pixel: None,
        pixel_data_offset: Some(pixel_data_offset),
        value_offset,
        value_length: 0,
        complete: false,
        method: None,
        spans: None,
        fragments: 0,
        unsupported: None,
        values,
        header,
    };

    if encapsulated {
        let eot = extended_offset_table(&object, frames);
        index_encapsulated(source, eot, size, frames, options, &mut index)?;
    } else {
        index_native(size, location, &pixel, frames, &mut index);
    }
    index.pixel = Some(pixel);
    Ok(index)
}

fn index_native(
    size: u64,
    location: DeferredValueLocation,
    pixel: &PixelFacts,
    frames: usize,
    index: &mut FrameIndex,
) {
    let value_offset = index.value_offset;
    index.method = Some(FrameIndexMethod::Native);
    index.value_length = location
        .defined_length()
        .unwrap_or(size.saturating_sub(value_offset));
    // YBR_FULL_422 stores two samples per pixel whatever SamplesPerPixel says (render.rs
    // frame_layout).
    let samples = if pixel.photometric_interpretation == "YBR_FULL_422" {
        2
    } else {
        u64::from(pixel.samples_per_pixel)
    };
    let frame_len = u64::from(pixel.rows)
        * u64::from(pixel.columns)
        * samples
        * u64::from(pixel.bits_allocated)
        / 8;
    let needed = frames as u64 * frame_len;
    index.complete = location.defined_length().is_some()
        && value_offset + index.value_length <= size
        && index.value_length >= needed;
    if pixel.bits_allocated == 1 {
        index.unsupported = Some("bitpacked");
        return;
    }
    index.spans = Some(
        (0..frames as u64)
            .map(|i| (value_offset + i * frame_len, frame_len))
            .collect(),
    );
}

fn index_encapsulated<R: Read + Seek + ?Sized>(
    source: &mut R,
    eot: Option<(Vec<u64>, Vec<u64>)>,
    size: u64,
    frames: usize,
    options: &IndexFramesOptions,
    index: &mut FrameIndex,
) -> Result<(), ReadError> {
    let value_offset = index.value_offset;
    if options.use_offset_tables {
        if let Some(found) = offset_table_spans(source, size, frames, value_offset, eot)? {
            apply_tables(index, found, value_offset, size);
            return Ok(());
        }
    }

    let mut walker = Walker::new(source, size, options.window.max(16));
    let bot = walker.item_at(value_offset)?;
    let first_item = match bot {
        Some((ITEM, len)) if len != u32::MAX => value_offset + 8 + u64::from(len),
        _ => {
            // No BOT item: nothing to index.
            index.method = Some(FrameIndexMethod::Scan);
            index.value_length = size.saturating_sub(value_offset);
            index.unsupported = Some("fragments_ambiguous");
            return Ok(());
        }
    };
    let walk = walker.walk(first_item, true)?;
    index.method = Some(FrameIndexMethod::Scan);
    index.fragments = walk.fragments.len() as u32;
    index.complete = walk.delimiter.is_some();
    index.value_length = match walk.delimiter {
        Some(delimiter) => delimiter + 8 - value_offset,
        None => size.saturating_sub(value_offset),
    };

    let fragments = &walk.fragments;
    let groups: Vec<usize> = if fragments.len() == frames {
        (0..frames).collect()
    } else if frames == 1 {
        vec![0]
    } else {
        (0..fragments.len())
            .filter(|&i| i == 0 || starts_frame(&fragments[i].head))
            .collect()
    };
    if groups.len() != frames || fragments.is_empty() {
        index.unsupported = Some("fragments_ambiguous");
        return Ok(());
    }
    let spans = groups
        .iter()
        .enumerate()
        .map(|(g, &first)| {
            let last = groups.get(g + 1).map_or(fragments.len(), |&next| next) - 1;
            let start = fragments[first].offset;
            let end = (fragments[last].offset + 8 + u64::from(fragments[last].length)).min(size);
            (start, end - start)
        })
        .collect();
    index.spans = Some(spans);
    Ok(())
}

/// SOI (JPEG family), SOC + SIZ (a raw J2K / HTJ2K codestream) or the JP2 signature box.
fn starts_frame(head: &[u8; 8]) -> bool {
    head[..2] == [0xFF, 0xD8]
        || head[..4] == [0xFF, 0x4F, 0xFF, 0x51]
        || *head == [0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20]
}

/// Frame starts from an offset table, plus what the tail walk found.
struct TableSpans {
    method: FrameIndexMethod,
    starts: Vec<u64>,
    tail: Walk,
}

fn apply_tables(index: &mut FrameIndex, found: TableSpans, value_offset: u64, size: u64) {
    let TableSpans {
        method,
        starts,
        tail,
    } = found;
    let last_end = tail_end(&tail, size);
    let spans = starts
        .iter()
        .enumerate()
        .map(|(i, &start)| {
            let end = starts.get(i + 1).copied().unwrap_or(last_end);
            (start, end - start)
        })
        .collect();
    index.method = Some(method);
    index.spans = Some(spans);
    index.fragments = (starts.len() - 1 + tail.fragments.len()) as u32;
    index.complete = tail.delimiter.is_some();
    index.value_length = match tail.delimiter {
        Some(delimiter) => delimiter + 8 - value_offset,
        None => size.saturating_sub(value_offset),
    };
}

/// Where the last frame ends: the delimiter, else (truncated) the end of what was walked.
fn tail_end(tail: &Walk, size: u64) -> u64 {
    tail.delimiter.unwrap_or_else(|| {
        tail.fragments
            .last()
            .map_or(size, |f| (f.offset + 8 + u64::from(f.length)).min(size))
    })
}

/// Frame starts from the EOT, else the BOT; `None` when neither validates.
fn offset_table_spans<R: Read + Seek + ?Sized>(
    source: &mut R,
    size: u64,
    frames: usize,
    value_offset: u64,
    eot: Option<(Vec<u64>, Vec<u64>)>,
) -> Result<Option<TableSpans>, ReadError> {
    let bot_header = read_at(source, value_offset, 8)?;
    let Some((ITEM, bot_len)) = parse_item_header(&bot_header) else {
        return Ok(None);
    };
    if bot_len == u32::MAX {
        return Ok(None);
    }
    let first_item = value_offset + 8 + u64::from(bot_len);

    if let Some((offsets, lengths)) = eot {
        let starts: Option<Vec<u64>> = offsets
            .iter()
            .map(|&offset| first_item.checked_add(offset))
            .collect();
        if let Some(starts) = starts {
            if let Some(tail) = validate_starts(source, size, &starts)? {
                let last_end = tail_end(&tail, size);
                let fits = (0..frames).all(|i| {
                    let end = starts.get(i + 1).copied().unwrap_or(last_end);
                    end >= starts[i] + 8 && lengths[i] <= end - starts[i] - 8
                });
                if fits {
                    return Ok(Some(TableSpans {
                        method: FrameIndexMethod::Eot,
                        starts,
                        tail,
                    }));
                }
            }
        }
    }

    if bot_len as usize != frames * 4 {
        return Ok(None);
    }
    let table = read_at(source, value_offset + 8, bot_len as usize)?;
    if table.len() != bot_len as usize {
        return Ok(None);
    }
    let bot: Vec<u64> = table
        .chunks_exact(4)
        .map(|c| u64::from(u32::from_le_bytes([c[0], c[1], c[2], c[3]])))
        .collect();
    if bot[0] != 0 || bot.windows(2).any(|w| w[1] <= w[0]) {
        return Ok(None);
    }
    if first_item + bot[frames - 1] >= size {
        return Ok(None);
    }
    let starts: Vec<u64> = bot.iter().map(|&offset| first_item + offset).collect();
    Ok(
        validate_starts(source, size, &starts)?.map(|tail| TableSpans {
            method: FrameIndexMethod::Bot,
            starts,
            tail,
        }),
    )
}

/// The EOT and its lengths, when both are present with one entry per frame.
fn extended_offset_table(
    object: &DefaultDicomObject,
    frames: usize,
) -> Option<(Vec<u64>, Vec<u64>)> {
    let table = |tag| {
        object
            .get(tag)
            .and_then(|element| element.to_multi_int::<u64>().ok())
            .filter(|values| values.len() == frames)
    };
    Some((
        table(tags::EXTENDED_OFFSET_TABLE)?,
        table(tags::EXTENDED_OFFSET_TABLE_LENGTHS)?,
    ))
}

/// Strictly increasing starts inside the source, item tags at the first, middle and last, and a
/// walk of the last frame's items that ends at the delimiter (or the end of a truncated source).
/// `None` when any check fails.
fn validate_starts<R: Read + Seek + ?Sized>(
    source: &mut R,
    size: u64,
    starts: &[u64],
) -> Result<Option<Walk>, ReadError> {
    let n = starts.len();
    if n == 0 || starts.windows(2).any(|w| w[1] <= w[0]) || starts[n - 1] >= size {
        return Ok(None);
    }
    for i in [0, n / 2, n - 1] {
        let bytes = read_at(source, starts[i], 8)?;
        if !matches!(parse_item_header(&bytes), Some((ITEM, _))) {
            return Ok(None);
        }
    }
    let mut walker = Walker::new(source, size, SMALL_REFILL);
    let tail = walker.walk(starts[n - 1], false)?;
    if tail.malformed {
        return Ok(None);
    }
    Ok(Some(tail))
}

struct Fragment {
    offset: u64,
    length: u32,
    head: [u8; 8],
}

struct Walk {
    fragments: Vec<Fragment>,
    /// Offset of the sequence delimiter item, when reached.
    delimiter: Option<u64>,
    /// Stopped at something that is neither an item nor the delimiter (not the source's end).
    malformed: bool,
}

/// Windowed reads over the source: a refill reads `window` bytes at the position asked for, or
/// [`SMALL_REFILL`] bytes right after a fragment longer than the window was skipped.
struct Walker<'a, R: ?Sized> {
    source: &'a mut R,
    size: u64,
    window: usize,
    buf: Vec<u8>,
    buf_start: u64,
}

impl<'a, R: Read + Seek + ?Sized> Walker<'a, R> {
    fn new(source: &'a mut R, size: u64, window: usize) -> Self {
        Self {
            source,
            size,
            window,
            buf: Vec::new(),
            buf_start: 0,
        }
    }

    /// Up to `len` bytes at `pos` (fewer only at the end of the source).
    fn bytes_at(&mut self, pos: u64, len: usize, refill: usize) -> Result<&[u8], ReadError> {
        let available = self.size.saturating_sub(pos).min(len as u64) as usize;
        let buf_end = self.buf_start + self.buf.len() as u64;
        if pos < self.buf_start || pos + available as u64 > buf_end {
            let want = self.size.saturating_sub(pos).min(refill.max(len) as u64) as usize;
            self.buf = read_at(self.source, pos, want)?;
            self.buf_start = pos;
        }
        let start = (pos - self.buf_start) as usize;
        let end = (start + available).min(self.buf.len());
        Ok(&self.buf[start..end])
    }

    fn item_at(&mut self, pos: u64) -> Result<Option<(Tag, u32)>, ReadError> {
        let window = self.window;
        Ok(parse_item_header(self.bytes_at(pos, 8, window)?))
    }

    /// Walk item headers from `pos` to the sequence delimiter, recording each fragment (and,
    /// with `heads`, its first 8 value bytes).
    fn walk(&mut self, mut pos: u64, heads: bool) -> Result<Walk, ReadError> {
        let mut fragments = Vec::new();
        let mut refill = self.window;
        let want = if heads { 16 } else { 8 };
        loop {
            let bytes = self.bytes_at(pos, want, refill)?;
            let Some((tag, length)) = parse_item_header(bytes) else {
                // The source ends inside an item header.
                return Ok(Walk {
                    fragments,
                    delimiter: None,
                    malformed: bytes.len() >= 8,
                });
            };
            if tag == SEQUENCE_DELIMITER {
                return Ok(Walk {
                    fragments,
                    delimiter: Some(pos),
                    malformed: false,
                });
            }
            if tag != ITEM || length == u32::MAX {
                return Ok(Walk {
                    fragments,
                    delimiter: None,
                    malformed: true,
                });
            }
            let mut head = [0u8; 8];
            let value = &bytes[8..];
            head[..value.len()].copy_from_slice(value);
            fragments.push(Fragment {
                offset: pos,
                length,
                head,
            });
            let next = pos + 8 + u64::from(length);
            if next > self.size {
                return Ok(Walk {
                    fragments,
                    delimiter: None,
                    malformed: false,
                });
            }
            refill = if length as usize > self.window {
                SMALL_REFILL
            } else {
                self.window
            };
            pos = next;
        }
    }
}

/// `(tag, length)` of an item header (always Little Endian), `None` when shorter than 8 bytes.
fn parse_item_header(bytes: &[u8]) -> Option<(Tag, u32)> {
    let bytes: &[u8; 8] = bytes.get(..8)?.try_into().ok()?;
    let group = u16::from_le_bytes([bytes[0], bytes[1]]);
    let element = u16::from_le_bytes([bytes[2], bytes[3]]);
    let length = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    Some((Tag(group, element), length))
}

/// Up to `len` bytes at `pos`: fewer only when the source ends first.
fn read_at<R: Read + Seek + ?Sized>(
    source: &mut R,
    pos: u64,
    len: usize,
) -> Result<Vec<u8>, ReadError> {
    source
        .seek(SeekFrom::Start(pos))
        .map_err(|e| io_error(e, "seeking in Pixel Data"))?;
    let mut buf = vec![0u8; len];
    let mut filled = 0;
    while filled < len {
        match source.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(read) => filled += read,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(io_error(e, "reading Pixel Data")),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

fn u16_of(object: &DefaultDicomObject, tag: Tag) -> Option<u16> {
    object.get(tag).and_then(|element| element.uint16().ok())
}

fn text_of(object: &DefaultDicomObject, tag: Tag) -> String {
    object
        .get(tag)
        .and_then(|element| element.to_str().ok())
        .map(|value| {
            value
                .trim_matches(|c: char| c == '\0' || c.is_whitespace())
                .to_owned()
        })
        .unwrap_or_default()
}

fn has_bytes(element: Option<&dcmnorm_object::InMemElement>) -> bool {
    element
        .and_then(|element| element.to_bytes().ok())
        .is_some_and(|bytes| !bytes.is_empty())
}

fn pixel_facts(object: &DefaultDicomObject, uid: String, encapsulated: bool) -> PixelFacts {
    let number_of_frames = text_of(object, tags::NUMBER_OF_FRAMES)
        .split('\\')
        .next()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(1)
        .max(1);
    let optical_path_icc = object
        .get(tags::OPTICAL_PATH_SEQUENCE)
        .and_then(|element| element.value().items())
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| has_bytes(item.get(tags::ICC_PROFILE)))
        });
    PixelFacts {
        transfer_syntax_uid: uid,
        rows: u16_of(object, tags::ROWS).unwrap_or(0),
        columns: u16_of(object, tags::COLUMNS).unwrap_or(0),
        samples_per_pixel: u16_of(object, tags::SAMPLES_PER_PIXEL).unwrap_or(1),
        bits_allocated: u16_of(object, tags::BITS_ALLOCATED).unwrap_or(0),
        bits_stored: u16_of(object, tags::BITS_STORED).unwrap_or(0),
        high_bit: u16_of(object, tags::HIGH_BIT).unwrap_or(0),
        pixel_representation: u16_of(object, tags::PIXEL_REPRESENTATION).unwrap_or(0),
        photometric_interpretation: text_of(object, tags::PHOTOMETRIC_INTERPRETATION),
        planar_configuration: u16_of(object, tags::PLANAR_CONFIGURATION).unwrap_or(0),
        number_of_frames,
        encapsulated,
        has_icc_profile: has_bytes(object.get(tags::ICC_PROFILE)) || optical_path_icc,
        has_modality_lut_sequence: object.get(tags::MODALITY_LUT_SEQUENCE).is_some(),
    }
}

fn frame_values(object: &DefaultDicomObject, pixel: &PixelFacts, frames: usize) -> FrameValues {
    let mut values = FrameValues {
        slope: Vec::with_capacity(frames),
        intercept: Vec::with_capacity(frames),
        window_center: Vec::with_capacity(frames),
        window_width: Vec::with_capacity(frames),
        invert: resolve_grayscale_invert(object, &pixel.photometric_interpretation),
    };
    for frame in 0..frames {
        let (slope, intercept) = resolve_rescale(object, frame);
        let (center, width) = resolve_default_window(object, frame);
        values.slope.push(slope);
        values.intercept.push(intercept);
        values.window_center.push(center.unwrap_or(f64::NAN));
        values.window_width.push(width.unwrap_or(f64::NAN));
    }
    values
}
