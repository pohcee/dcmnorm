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

use std::cell::Cell;
use std::io::{BufReader, Read, Seek, SeekFrom};

use dcmnorm_core::{Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_encoding::transfer_syntax::{Endianness, TransferSyntaxIndex};
use dcmnorm_object::{DefaultDicomObject, FileMetaTable, OpenFileOptions, ReadPreamble};
use dcmnorm_transcode::TransferSyntaxRegistry;

use super::io::{
    is_htj2k_transfer_syntax, is_jpeg2000_transfer_syntax, is_jpeg_ls_transfer_syntax,
    is_jpeg_xl_transfer_syntax, normalize_transfer_syntax_uid,
};
use super::render::{
    has_embedded_overlay, resolve_default_window, resolve_grayscale_invert, resolve_rescale,
};
use super::types::ReadError;

/// How `index_frames` reads the source.
#[derive(Clone, Debug)]
pub struct IndexFramesOptions {
    /// Bytes per windowed read of the fragment scan. Not used with `available`, which reads the
    /// item headers alone.
    pub window: usize,
    /// Trust the Extended / Basic Offset Table when they validate. `false` always scans (the
    /// recovery path when a span from an offset table turned out wrong).
    pub use_offset_tables: bool,
    /// Only bytes `[0, available)` of the source are there yet; the source's size is the whole
    /// file's. Nothing beyond is read, and what can't be known without it is left out of the
    /// index with [`FrameIndex::need_bytes`] set, never an error. `None` (or the size or more):
    /// the source is whole.
    pub available: Option<u64>,
    /// [`FrameIndex::resume`] of an earlier index of the same file: the fragments it walked
    /// aren't read again. Valid only while the bytes that were there then stay the same: drop it
    /// when the download starts again or the object is replaced, or the spans can be wrong, also
    /// in a complete index. Only a sample of the fragments is checked; a misfit that is noticed
    /// (another header or size, junk) is ignored.
    pub resume: Option<Vec<u32>>,
    /// Find the frames of Float (7FE0,0008) or Double Float (7FE0,0009) Pixel Data in an object that has
    /// no Pixel Data: `bits_allocated` is 32 or 64 then, and [`FrameIndex::floats`] is set. No
    /// [`super::FrameDecoder`] takes such frames.
    pub float_pixels: bool,
}

impl Default for IndexFramesOptions {
    fn default() -> Self {
        Self {
            window: 4 * 1024 * 1024,
            use_offset_tables: true,
            available: None,
            resume: None,
            float_pixels: false,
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
    /// Native 8-bit Pixel Data stored as OW in Explicit VR Big Endian: each 16-bit word's two
    /// bytes are swapped (samples 0 and 1 stored as `[s1, s0]`). The decoders undo it.
    pub byte_swapped: bool,
    /// An overlay lies in the bits of each sample above BitsStored (retired in 2004). They are no part of the value.
    pub overlay_in_pixels: bool,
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
    /// `false`: the source, or the part of it that is there ([`Self::need_bytes`]), ends inside
    /// Pixel Data or before it.
    pub complete: bool,
    pub method: Option<FrameIndexMethod>,
    /// `(offset, length)` per frame. Native: the frame's raw bytes. Encapsulated: from the first
    /// fragment's item tag through the end of its last fragment's value.
    pub spans: Option<Vec<(u64, u64)>>,
    /// Encapsulated fragments, excluding the BOT item; 0 native. The scan counts every one;
    /// the offset table modes, which don't walk the fragments, count one per frame plus the
    /// last frame's extra fragments.
    pub fragments: u32,
    /// Why `spans` is `None`: `"bitpacked"`, `"byteswapped"` (a byte-swapped 8-bit frame of an
    /// odd byte count, whose last sample sits in the next frame's word), `"fragments_ambiguous"`
    /// or `"no_pixel_data"`.
    pub unsupported: Option<&'static str>,
    /// Grey only (`SamplesPerPixel` 1).
    pub values: Option<FrameValues>,
    /// Only with [`IndexFramesOptions::available`], when the bytes there end before the index
    /// does: no fewer bytes give more. `spans` then holds the first frames found whole within
    /// `available`, and without `pixel` the header itself isn't all there. The spans are
    /// provisional until `complete`: an index of more bytes may change or withdraw them.
    /// Never set together with `unsupported`, which is final: more bytes don't give spans.
    pub need_bytes: Option<u64>,
    /// With `need_bytes`, once fragments were walked: what they are, for
    /// [`IndexFramesOptions::resume`] of the next index of the same, unchanged file. Opaque.
    pub resume: Option<Vec<u32>>,
    /// The frames hold floating point numbers ([`IndexFramesOptions::float_pixels`]).
    pub floats: bool,
    /// The source bytes `[0, pixel_data_offset)`; empty without Pixel Data.
    pub header: Vec<u8>,
}

/// The elements that hold pixels as floating point numbers.
const FLOAT_PIXELS: [Tag; 2] = [tags::FLOAT_PIXEL_DATA, tags::DOUBLE_FLOAT_PIXEL_DATA];

const ITEM: Tag = Tag(0xFFFE, 0xE000);
const SEQUENCE_DELIMITER: Tag = Tag(0xFFFE, 0xE0DD);
/// The refill after a fragment longer than the window: its successor's header is all we need.
const SMALL_REFILL: usize = 64 * 1024;

/// A narrow walk reads a [`SMALL_REFILL`] block after a fragment up to this long (several headers
/// at once), else each header alone.
const NARROW_BLOCKS: usize = SMALL_REFILL / 4;

/// The first read of the header in [`Preambled::buffered`].
const FIRST_BLOCK: usize = 8 * 1024;

const PREAMBLE_LEN: u64 = 128;

/// The first `end` bytes of `inner` behind `lead` virtual zero bytes, so a file with no preamble
/// reads as a Part 10 one.
struct Preambled<'a, R: ?Sized> {
    inner: &'a mut R,
    lead: u64,
    end: u64,
    pos: u64,
    /// The most one read takes.
    block: usize,
}

impl<'a, R: Read + Seek + ?Sized> Preambled<'a, R> {
    fn new(inner: &'a mut R, lead: u64, end: u64) -> Self {
        Self {
            inner,
            lead,
            end,
            pos: 0,
            block: usize::MAX,
        }
    }

    /// For a source without read-ahead that is asked again and again: the first block is small,
    /// as most headers are, and each is twice the last, up to [`SMALL_REFILL`].
    fn buffered(mut self, growing: bool) -> BufReader<Self> {
        if !growing {
            return BufReader::new(self);
        }
        self.block = FIRST_BLOCK;
        BufReader::with_capacity(SMALL_REFILL, self)
    }
}

impl<R: Read + Seek + ?Sized> Read for Preambled<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos < self.lead {
            let n = buf.len().min((self.lead - self.pos) as usize);
            buf[..n].fill(0);
            self.pos += n as u64;
            return Ok(n);
        }
        let there = (self.lead.saturating_add(self.end)).saturating_sub(self.pos);
        let len = there.min(buf.len().min(self.block) as u64) as usize;
        let n = self.inner.read(&mut buf[..len])?;
        if self.block < SMALL_REFILL {
            self.block *= 2;
        }
        self.pos += n as u64;
        Ok(n)
    }
}

impl<R: Read + Seek + ?Sized> Seek for Preambled<'_, R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let target = match to {
            SeekFrom::Start(n) => n,
            SeekFrom::Current(d) => self.pos.checked_add_signed(d).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before start")
            })?,
            SeekFrom::End(d) => {
                let end = self.inner.seek(SeekFrom::End(d))?;
                self.pos = end + self.lead;
                return Ok(self.pos);
            }
        };
        if target >= self.lead {
            self.inner.seek(SeekFrom::Start(target - self.lead))?;
        } else {
            self.inner.seek(SeekFrom::Start(0))?;
        }
        self.pos = target;
        Ok(target)
    }
}

/// Where the header parser is in what it reads, and where it wanted to be when that ended.
#[derive(Default)]
struct Progress {
    pos: Cell<u64>,
    /// The end of the last element value whose header was read.
    value_end: Cell<u64>,
    /// The end of the first read that found no more bytes.
    short: Cell<Option<u64>>,
}

/// Notes `inner`'s position, and the first read past its end, in `progress`. The parser reads
/// exactly what it parses, so a read past the end is never read-ahead.
struct Watched<'a, R> {
    inner: R,
    progress: &'a Progress,
}

impl<R: Read> Read for Watched<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        let Progress {
            pos,
            value_end,
            short,
        } = self.progress;
        if n == 0 && !buf.is_empty() && short.get().is_none() {
            let wanted = pos.get().saturating_add(buf.len() as u64);
            short.set(Some(wanted.max(value_end.get())));
        }
        pos.set(pos.get() + n as u64);
        Ok(n)
    }
}

impl<R: Seek> Seek for Watched<'_, R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let pos = self.inner.seek(to)?;
        self.progress.pos.set(pos);
        Ok(pos)
    }

    /// Not by [`Self::seek`], which would throw away what a `BufReader` has read.
    fn stream_position(&mut self) -> std::io::Result<u64> {
        self.inner.stream_position()
    }
}

/// The index of a source whose header isn't all there yet.
fn header_pending(need: u64) -> FrameIndex {
    FrameIndex {
        complete: false,
        unsupported: None,
        need_bytes: Some(need),
        ..no_pixel_data()
    }
}

fn no_pixel_data() -> FrameIndex {
    FrameIndex {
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
        need_bytes: None,
        resume: None,
        floats: false,
        header: Vec::new(),
    }
}

fn io_error(source: std::io::Error, context: &'static str) -> ReadError {
    ReadError::Io { source, context }
}

/// Index every frame of the Part 10 `source` (read from its start). Pixel Data itself is never
/// read, only item headers (and, for the scan, each fragment's first 8 bytes).
///
/// Errors (callers read those sources whole, or report them):
/// - no File Meta, or a deflated transfer syntax;
/// - a NumberOfFrames the Pixel Data value can't hold (`ReadError::ImpossibleNumberOfFrames`):
///   native frames whose bits overflow or exceed the value's length, more encapsulated frames
///   than 8-byte item headers fit in the value, or more than [`MAX_FRAMES`]. This bounds every
///   per-frame allocation by the source's size and by a fixed ceiling.
///
/// Encapsulated Pixel Data with a defined length (non-conformant, but seen) is walked only to
/// the value's end, never into the elements after it. The scan keeps at most
/// `min(max(64 * frames, 65536), MAX_SCAN_FRAGMENTS)` fragments for grouping; past that it only
/// counts them and reports `fragments_ambiguous`, so its memory doesn't grow with a file of tiny
/// fragments, whatever NumberOfFrames says.
///
/// With [`IndexFramesOptions::available`] the same index, as far as the bytes there tell it.
/// Damage within them is found as in the whole file; what they cut off is never an error. A frame
/// is listed only when nothing there speaks against it; in doubt it and all after it wait for
/// the end of the value, so that no frame is listed under another one's number:
/// - native: when its bytes are there;
/// - encapsulated: when its first fragment and the next frame's are seen to start a frame
///   ([`FrameStart`]; a codec with nothing to tell that by lists nothing before the end). Without
///   an offset table every fragment up to there must start one. With a table its starts must be
///   exactly the fragments that do, each checked up to the last frame listed.
///
/// Spans stay provisional until `complete`: two faults that agree (a lost marker where the table
/// is wrong too) show only later, and a file that turns out `fragments_ambiguous` may have listed
/// frames before. Compare the spans of each call with the last, and drop what came from a changed
/// or missing one.
///
/// Until the index is complete `value_length` (undefined length) runs to the source's end,
/// `fragments` counts those found so far, and `method` is `None` while the Basic Offset Table
/// isn't all there.
///
/// Such an index reads the header, the Basic Offset Table and 16 bytes per fragment (64 KiB
/// blocks where fragments are up to 16 KiB). With [`IndexFramesOptions::resume`] it reads only
/// the new fragments', and those of at most [`RESUME_SAMPLES`] old ones to check them.
pub fn index_frames<R: Read + Seek + ?Sized>(
    source: &mut R,
    options: &IndexFramesOptions,
) -> Result<FrameIndex, ReadError> {
    let size = source
        .seek(SeekFrom::End(0))
        .map_err(|e| io_error(e, "reading source length"))?;
    let there = options
        .available
        .map_or(size, |available| available.min(size));
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| io_error(e, "seeking to source start"))?;

    // A file whose "DICM" magic is at offset 0 (no 128-byte preamble) is parsed behind a
    // virtual zero preamble; the offsets the parser reports are shifted back afterwards.
    // Only when the magic is at 0 and not also at 128 (a preamble may itself start "DICM").
    let mut head = [0u8; 132];
    let head_len = there.min(132) as usize;
    if there < size && head_len < head.len() {
        return Ok(header_pending(size.min(132)));
    }
    let mut filled = 0;
    while filled < head_len {
        match source.read(&mut head[filled..head_len]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(io_error(e, "reading the source start")),
        }
    }
    let lead =
        if filled >= 4 && &head[..4] == b"DICM" && !(filled == 132 && &head[128..] == b"DICM") {
            PREAMBLE_LEN
        } else {
            0
        };
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| io_error(e, "seeking to source start"))?;

    let progress = Progress::default();
    let parsed = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader_deferring(
            Watched {
                inner: Preambled::new(&mut *source, lead, there)
                    .buffered(options.available.is_some()),
                progress: &progress,
            },
            None,
            // Defers floating point pixels alone: it sees each value's length before the value is read.
            &|header| {
                let length = header.len.get().map_or(0, u64::from);
                progress.value_end.set(progress.pos.get() + length);
                options.float_pixels && FLOAT_PIXELS.contains(&header.tag)
            },
            false,
            true,
        );
    if let (true, Some(wanted)) = (there < size, progress.short.get()) {
        // Whatever the parser made of the cut, the header goes on past it.
        return Ok(header_pending(wanted.saturating_sub(lead).min(size)));
    }
    let Some((object, deferred)) = parsed? else {
        // Only a dataset-compressed (deflated) transfer syntax gets here.
        source
            .seek(SeekFrom::Start(0))
            .map_err(|e| io_error(e, "seeking to source start"))?;
        let uid =
            FileMetaTable::read_from(BufReader::new(Preambled::new(&mut *source, lead, there)))?
                .map(|meta| meta.transfer_syntax().trim_end_matches('\0').to_owned())
                .unwrap_or_default();
        return Err(ReadError::UnsupportedTransferSyntax { uid });
    };

    let floats = if options.float_pixels {
        &FLOAT_PIXELS[..]
    } else {
        &[]
    };
    let found = [tags::PIXEL_DATA]
        .iter()
        .chain(floats)
        .find_map(|&tag| Some((tag, deferred.value(tag)?)));
    let Some((pixel_tag, location)) = found else {
        return Ok(no_pixel_data());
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
    let value_offset = location
        .offset
        .checked_sub(lead)
        .ok_or(ReadError::UnexpectedToken {
            context: "locating the Pixel Data element header",
        })?;
    let pixel_data_offset =
        value_offset
            .checked_sub(header_len)
            .ok_or(ReadError::UnexpectedToken {
                context: "locating the Pixel Data element header",
            })?;

    // The header, plus the Pixel Data tag to confirm the offset, in one read.
    let mut header = read_at(source, there, 0, pixel_data_offset as usize + 4)?;
    let expected_tag = if big_endian {
        [0x7F, 0xE0, 0x00, pixel_tag.1 as u8]
    } else {
        [0xE0, 0x7F, pixel_tag.1 as u8, 0x00]
    };
    if header.len() != pixel_data_offset as usize + 4
        || header[pixel_data_offset as usize..] != expected_tag
    {
        return Err(ReadError::UnexpectedToken {
            context: "locating the Pixel Data element header",
        });
    }
    header.truncate(pixel_data_offset as usize);

    let floats = pixel_tag != tags::PIXEL_DATA;
    let mut pixel = pixel_facts(&object, uid, encapsulated && !floats);
    if floats {
        // The element says it better than Bits Allocated could.
        pixel.bits_allocated = if pixel_tag == tags::FLOAT_PIXEL_DATA {
            32
        } else {
            64
        };
    }
    let encapsulated = pixel.encapsulated;
    pixel.byte_swapped = !encapsulated
        && big_endian
        && pixel.bits_allocated == 8
        && object
            .get(tags::PIXEL_DATA)
            .is_some_and(|element| element.vr() == VR::OW);
    let frames = pixel.number_of_frames.max(1) as usize;
    let defined_end = location
        .defined_length()
        .map(|length| value_offset.saturating_add(length));
    let limit = defined_end.map_or(size, |end| end.min(size));
    let value_length = location
        .defined_length()
        .unwrap_or(size.saturating_sub(value_offset));
    check_frames(&pixel, frames, value_offset, value_length)?;
    let values = (pixel.samples_per_pixel == 1).then(|| frame_values(&object, &pixel, frames));

    let mut index = FrameIndex {
        pixel: None,
        pixel_data_offset: Some(pixel_data_offset),
        value_offset,
        value_length,
        complete: false,
        method: None,
        spans: None,
        fragments: 0,
        unsupported: None,
        values,
        need_bytes: None,
        resume: None,
        floats,
        header,
    };

    if encapsulated {
        let extent = Extent {
            value_offset,
            limit,
            there: limit.min(there),
            narrow: options.available.is_some(),
            defined_end,
            keep: frames.saturating_mul(64).clamp(65_536, MAX_SCAN_FRAGMENTS),
            start_markers: has_start_markers(&pixel.transfer_syntax_uid),
            frame_start: FrameStart::of(&pixel),
        };
        let eot = extended_offset_table(&object, frames);
        index_encapsulated(source, eot, extent, frames, options, &mut index)?;
    } else {
        index_native(
            size,
            there,
            location.defined_length().is_some(),
            &pixel,
            frames,
            &mut index,
        );
    }
    index.pixel = Some(pixel);
    Ok(index)
}

/// The most frames `index_frames` indexes, whatever the Pixel Data length: 2^22 (4,194,304).
/// Each frame costs 16 bytes of span plus 32 of per-frame values, so the ceiling bounds an
/// index at about 200 MB however a header lies. Real data is far below it: the largest
/// whole-slide level (about 25,000 tiles), breast tomosynthesis and 4D cine (a few thousand
/// frames) all fit with two orders of magnitude to spare.
pub(crate) const MAX_FRAMES: usize = 1 << 22;

/// The most fragments the scan keeps for grouping, whatever the frame count: 2^22, about
/// 100 MB of 24-byte records. Without it a crafted file declaring [`MAX_FRAMES`] frames over
/// tens of millions of tiny fragments exhausts wasm32's 4 GB (a trap, not an error). Past it
/// the scan only counts and reports `fragments_ambiguous` (the bounded whole-read path); at
/// most one fragment per frame of a `MAX_FRAMES` file still fits.
pub(crate) const MAX_SCAN_FRAGMENTS: usize = 1 << 22;

/// Rejects a NumberOfFrames (with the pixel layout) that needs more bytes than the Pixel Data
/// value can hold, or that passes [`MAX_FRAMES`], before anything is allocated per frame:
/// native data needs every frame's bits within the value (or what the source holds of it, when
/// its length is undefined); encapsulated data needs at least one 8-byte item header per frame
/// within the value.
fn check_frames(
    pixel: &PixelFacts,
    frames: usize,
    value_offset: u64,
    value_length: u64,
) -> Result<(), ReadError> {
    let invalid = |detail: String| ReadError::ImpossibleNumberOfFrames { detail };
    if frames > MAX_FRAMES {
        return Err(invalid(format!(
            "{frames} frames, more than the {MAX_FRAMES} supported"
        )));
    }
    let frames = frames as u64;
    if pixel.encapsulated {
        if frames > value_length / 8 {
            return Err(invalid(format!(
                "{frames} frames need more than the {value_length} bytes of encapsulated \
                 Pixel Data at offset {value_offset}"
            )));
        }
        return Ok(());
    }
    let bits = native_frame_bits(pixel)
        .filter(|&bits| bits > 0)
        .ok_or_else(|| {
            invalid("native Pixel Data with an empty or overflowing frame size".into())
        })?;
    let fits = frames
        .checked_mul(bits)
        .is_some_and(|needed| needed <= value_length.saturating_mul(8));
    if !fits {
        return Err(invalid(format!(
            "{frames} frames of {bits} bits each need more than the {value_length} bytes of \
             Pixel Data"
        )));
    }
    Ok(())
}

/// Bits per native frame: Rows x Columns x samples x BitsAllocated (YBR_FULL_422 stores two
/// samples per pixel whatever SamplesPerPixel says, as render.rs `frame_layout` has it).
fn native_frame_bits(pixel: &PixelFacts) -> Option<u64> {
    let samples = if pixel.photometric_interpretation == "YBR_FULL_422" {
        2
    } else {
        u64::from(pixel.samples_per_pixel)
    };
    u64::from(pixel.rows)
        .checked_mul(u64::from(pixel.columns))?
        .checked_mul(samples)?
        .checked_mul(u64::from(pixel.bits_allocated))
}

/// Native spans. `check_frames` has bounded `frames * frame_len` by the value length.
fn index_native(
    size: u64,
    there: u64,
    defined: bool,
    pixel: &PixelFacts,
    frames: usize,
    index: &mut FrameIndex,
) {
    let value_offset = index.value_offset;
    index.method = Some(FrameIndexMethod::Native);
    let value_end = value_offset.saturating_add(index.value_length);
    index.complete = defined && value_end <= there;
    let pending = there < size && !index.complete;
    if pixel.bits_allocated == 1 {
        index.unsupported = Some("bitpacked");
        return;
    }
    let frame_len = native_frame_bits(pixel).unwrap_or(0) / 8;
    if pixel.byte_swapped && frame_len % 2 == 1 {
        index.unsupported = Some("byteswapped");
        return;
    }
    if pending {
        index.need_bytes = Some(value_end.min(size));
    }
    let whole = if pending {
        let bytes = there.saturating_sub(value_offset);
        bytes
            .checked_div(frame_len)
            .map_or(frames as u64, |whole| whole.min(frames as u64))
    } else {
        frames as u64
    };
    if whole < frames as u64 {
        let next_end = value_offset.saturating_add((whole + 1).saturating_mul(frame_len));
        index.need_bytes = Some(next_end.min(size));
    }
    index.spans = Some(
        (0..whole)
            .map(|i| {
                (
                    value_offset.saturating_add(i.saturating_mul(frame_len)),
                    frame_len,
                )
            })
            .collect(),
    );
}

/// Where an encapsulated value's items may be walked: up to `limit` (the source's end, or the
/// value's end when its length is defined), finishing at the delimiter or at `defined_end`.
#[derive(Clone, Copy)]
struct Extent {
    value_offset: u64,
    limit: u64,
    /// Where the bytes that are there end: `limit`, or less in a prefix of the source.
    there: u64,
    /// Read item headers alone, not windows: the source may be asked again and again.
    narrow: bool,
    defined_end: Option<u64>,
    /// Fragments the scan stores before giving up on grouping them (it still counts the rest).
    keep: usize,
    /// Every frame's codestream opens with a marker [`starts_frame`] knows (the JPEG family,
    /// JPEG-LS, JPEG 2000 and HTJ2K): offset-table starts are checked for it.
    start_markers: bool,
    /// What a frame's first fragment is told by, if anything.
    frame_start: Option<FrameStart>,
}

impl Extent {
    /// The bytes that must be there before `[pos, pos + len)` (as far as it lies before the
    /// limit) can be read, when they aren't.
    fn missing(&self, pos: u64, len: u64) -> Option<u64> {
        let end = pos.saturating_add(len).min(self.limit);
        (end > self.there).then_some(end)
    }

    /// Native-style value length: the defined one, else through the delimiter, else to the limit.
    fn value_length(&self, end: Option<u64>) -> u64 {
        match (self.defined_end, end) {
            (Some(defined_end), _) => defined_end - self.value_offset,
            (None, Some(delimiter)) => delimiter + 8 - self.value_offset,
            (None, None) => self.limit.saturating_sub(self.value_offset),
        }
    }
}

fn index_encapsulated<R: Read + Seek + ?Sized>(
    source: &mut R,
    eot: Option<(Vec<u64>, Vec<u64>)>,
    extent: Extent,
    frames: usize,
    options: &IndexFramesOptions,
    index: &mut FrameIndex,
) -> Result<(), ReadError> {
    let value_offset = extent.value_offset;
    index.method = Some(FrameIndexMethod::Scan);
    index.value_length = extent.value_length(None);
    if let Some(need) = extent.missing(value_offset, 8) {
        if options.use_offset_tables {
            index.method = None;
        }
        index.spans = Some(Vec::new());
        index.need_bytes = Some(need);
        return Ok(());
    }
    let bot_len = match parse_item_header(&read_at(source, extent.there, value_offset, 8)?) {
        Some((ITEM, len)) if len != u32::MAX => len,
        // No BOT item: nothing to index.
        _ => {
            index.unsupported = Some("fragments_ambiguous");
            return Ok(());
        }
    };
    let first_item = value_offset + 8 + u64::from(bot_len);
    let key = resume_key(&index.header, first_item, extent.limit);
    let window = options.window.max(16);
    let walk_all = |source: &mut R| {
        let known = match &options.resume {
            Some(resume) => known_fragments(source, extent, first_item, key, resume)?,
            None => Vec::new(),
        };
        Walker::new(source, extent, window).walk(first_item, known, true, extent.keep)
    };

    // In a prefix a table is checked against the fragments, so both ways need them.
    let mut walk = None;
    if extent.there < extent.limit {
        walk = Some(walk_all(&mut *source)?);
    }
    if options.use_offset_tables {
        let bot = (first_item, bot_len);
        match offset_table_spans(source, extent, bot, frames, eot, walk.as_ref())? {
            Table::Valid(found) => apply_tables(index, found, extent),
            Table::Pending(need) => {
                index.method = None;
                index.spans = Some(Vec::new());
                index.need_bytes = Some(need);
            }
            Table::Invalid => {}
        }
    }
    if index.spans.is_none() {
        let walk = match &walk {
            Some(walk) => walk,
            None => &*walk.insert(walk_all(source)?),
        };
        group_fragments(walk, extent, frames, index);
    }
    if index.need_bytes.is_some() {
        index.resume = walk.and_then(|walk| resume_data(key, &walk.fragments));
    }
    Ok(())
}

/// The spans a walk of every fragment gives.
fn group_fragments(walk: &Walk, extent: Extent, frames: usize, index: &mut FrameIndex) {
    index.fragments = u32::try_from(walk.count).unwrap_or(u32::MAX);
    index.complete = walk.end.is_some();
    index.value_length = extent.value_length(walk.end);

    let fragments = &walk.fragments;
    // Only the codec's own marker: another's bytes are ordinary data in its fragments.
    let marked = extent.frame_start.is_some_and(|start| start.is_marker());
    let by_marker = || (0..fragments.len()).filter(|&i| i == 0 || (marked && fragments[i].opens));
    let kept = walk.count == fragments.len() as u64;
    if let Some(need) = walk.need {
        // More fragments than frames, and no way to group them into that many.
        let hopeless =
            frames > 1 && fragments.len() > frames && (!marked || by_marker().count() > frames);
        if !kept || hopeless {
            index.unsupported = Some("fragments_ambiguous");
            return;
        }
        // One fragment per frame, or several: not known yet, but the same up to the first
        // fragment that doesn't start a frame (or that lost its marker).
        let spans = fragments
            .windows(2)
            .take_while(|pair| frames > 1 && pair[0].opens && pair[1].opens)
            .map(|pair| (pair[0].offset, pair[0].end() - pair[0].offset))
            .collect();
        index.spans = Some(spans);
        index.need_bytes = Some(need);
        return;
    }
    if !kept || fragments.is_empty() {
        // Too many fragments to keep in memory for grouping (or none at all).
        index.unsupported = Some("fragments_ambiguous");
        return;
    }
    let groups: Vec<usize> = if fragments.len() == frames {
        (0..frames).collect()
    } else if frames == 1 {
        vec![0]
    } else {
        by_marker().collect()
    };
    if groups.len() != frames {
        index.unsupported = Some("fragments_ambiguous");
        return;
    }
    let spans = groups
        .iter()
        .enumerate()
        .map(|(g, &first)| {
            let last = groups.get(g + 1).map_or(fragments.len(), |&next| next) - 1;
            let start = fragments[first].offset;
            let end = fragments[last].end().min(extent.limit);
            (start, end - start)
        })
        .collect();
    index.spans = Some(spans);
}

/// What a frame's first fragment is told by.
#[derive(Clone, Copy)]
enum FrameStart {
    /// SOI: the JPEG processes (.50-.70) and JPEG-LS.
    Jpeg,
    /// SOC + SIZ, or the JP2 signature box: JPEG 2000 and HTJ2K.
    Jpeg2000,
    /// A bare codestream's signature, or the container's `JXL ` box.
    JpegXl,
    /// The RLE header: 1 to 15 segments, the first right after the 64-byte header.
    Rle,
    /// Encapsulated Uncompressed: a fragment as long as a frame (padded to even).
    Length(u64),
}

impl FrameStart {
    fn of(pixel: &PixelFacts) -> Option<Self> {
        match normalize_transfer_syntax_uid(&pixel.transfer_syntax_uid) {
            uids::RLE_LOSSLESS => Some(Self::Rle),
            uids::ENCAPSULATED_UNCOMPRESSED_EXPLICIT_VR_LITTLE_ENDIAN => native_frame_bits(pixel)
                .filter(|&bits| bits > 0)
                .map(|bits| Self::Length(bits.div_ceil(8).next_multiple_of(2))),
            uid => Self::marker_of(uid),
        }
    }

    /// The transfer syntaxes whose every frame starts with a marker of the codec's.
    fn marker_of(uid: &str) -> Option<Self> {
        let jpeg = uid
            .strip_prefix("1.2.840.10008.1.2.4.")
            .and_then(|process| process.parse::<u32>().ok())
            .is_some_and(|process| (50..=70).contains(&process));
        if jpeg || is_jpeg_ls_transfer_syntax(uid) {
            Some(Self::Jpeg)
        } else if is_jpeg2000_transfer_syntax(uid) || is_htj2k_transfer_syntax(uid) {
            Some(Self::Jpeg2000)
        } else if is_jpeg_xl_transfer_syntax(uid) {
            Some(Self::JpegXl)
        } else {
            None
        }
    }

    fn is_marker(&self) -> bool {
        !matches!(self, Self::Rle | Self::Length(_))
    }

    /// Whether a fragment of `length` bytes beginning with `head` starts a frame.
    fn opens(&self, length: u32, head: &[u8; 8]) -> bool {
        match *self {
            Self::Jpeg => head[..2] == [0xFF, 0xD8],
            Self::Jpeg2000 => {
                head[..4] == [0xFF, 0x4F, 0xFF, 0x51]
                    || *head == [0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20]
            }
            Self::JpegXl => {
                head[..2] == [0xFF, 0x0A]
                    || *head == [0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20]
            }
            Self::Rle => (1..=15).contains(&head[0]) && head[1..] == [0, 0, 0, 64, 0, 0, 0],
            Self::Length(frame) => u64::from(length) == frame,
        }
    }
}

/// Transfer syntaxes whose every frame starts with a marker [`starts_frame`] recognises.
pub(crate) fn has_start_markers(uid: &str) -> bool {
    FrameStart::marker_of(normalize_transfer_syntax_uid(uid)).is_some()
}

/// Any codec's start marker: an offset table over frames of another codec than the transfer
/// syntax says is still a good one.
fn starts_frame(head: &[u8; 8]) -> bool {
    [FrameStart::Jpeg, FrameStart::Jpeg2000, FrameStart::JpegXl]
        .iter()
        .any(|marker| marker.opens(0, head))
}

/// What an offset table turned out to be.
enum Table {
    Valid(TableSpans),
    Invalid,
    /// The Basic Offset Table isn't all there: the bytes it needs.
    Pending(u64),
}

/// Frame starts from an offset table, plus what the tail walk found.
struct TableSpans {
    method: FrameIndexMethod,
    starts: Vec<u64>,
    tail: Tail,
}

/// How an offset table's checked frames end.
enum Tail {
    /// Every start was checked; the walk of the last frame.
    Last(Walk),
    /// In a prefix: the first `frames` (not all) are whole and checked, in `fragments`
    /// fragments, and no fewer than `need` bytes give more.
    Cut {
        frames: usize,
        fragments: u64,
        need: u64,
    },
}

fn apply_tables(index: &mut FrameIndex, found: TableSpans, extent: Extent) {
    let TableSpans {
        method,
        starts,
        tail,
    } = found;
    let (frames, fragments, last_end) = match &tail {
        Tail::Last(walk) => (
            starts.len(),
            starts.len() as u64 - 1 + walk.count,
            tail_end(walk, extent.limit),
        ),
        &Tail::Cut {
            frames, fragments, ..
        } => (frames, fragments, extent.limit),
    };
    let spans = starts
        .iter()
        .enumerate()
        .take(frames)
        .map(|(i, &start)| {
            let end = starts.get(i + 1).copied().unwrap_or(last_end);
            (start, end - start)
        })
        .collect();
    index.method = Some(method);
    index.spans = Some(spans);
    index.fragments = u32::try_from(fragments).unwrap_or(u32::MAX);
    match tail {
        Tail::Last(walk) => {
            index.complete = walk.end.is_some();
            index.value_length = extent.value_length(walk.end);
        }
        Tail::Cut { need, .. } => index.need_bytes = Some(need),
    }
}

/// Where the last frame ends: the delimiter (or defined end), else (truncated) the end of what
/// was walked.
fn tail_end(tail: &Walk, limit: u64) -> u64 {
    tail.end
        .unwrap_or_else(|| tail.last_end.map_or(limit, |end| end.min(limit)))
}

/// Frame starts from the EOT, else the BOT.
fn offset_table_spans<R: Read + Seek + ?Sized>(
    source: &mut R,
    extent: Extent,
    (first_item, bot_len): (u64, u32),
    frames: usize,
    eot: Option<(Vec<u64>, Vec<u64>)>,
    walk: Option<&Walk>,
) -> Result<Table, ReadError> {
    let value_offset = extent.value_offset;
    if let Some((offsets, lengths)) = eot {
        let starts: Option<Vec<u64>> = offsets
            .iter()
            .map(|&offset| first_item.checked_add(offset))
            .collect();
        if let Some(starts) = starts {
            if let Some(tail) = validate_starts(source, extent, &starts, walk)? {
                let last_end = match &tail {
                    Tail::Last(walk) => Some(tail_end(walk, extent.limit)),
                    Tail::Cut { .. } => None,
                };
                let fits = (0..frames).all(|i| {
                    let Some(end) = starts.get(i + 1).copied().or(last_end) else {
                        return true;
                    };
                    end >= starts[i] + 8 && lengths[i] <= end - starts[i] - 8
                });
                if fits {
                    return Ok(Table::Valid(TableSpans {
                        method: FrameIndexMethod::Eot,
                        starts,
                        tail,
                    }));
                }
            }
        }
    }

    if u64::from(bot_len) != frames as u64 * 4 {
        return Ok(Table::Invalid);
    }
    if let Some(need) = extent.missing(value_offset + 8, u64::from(bot_len)) {
        return Ok(Table::Pending(need));
    }
    let table = read_at(source, extent.there, value_offset + 8, bot_len as usize)?;
    if table.len() != bot_len as usize {
        return Ok(Table::Invalid);
    }
    let bot: Vec<u64> = table
        .chunks_exact(4)
        .map(|c| u64::from(u32::from_le_bytes([c[0], c[1], c[2], c[3]])))
        .collect();
    if bot[0] != 0 || bot.windows(2).any(|w| w[1] <= w[0]) {
        return Ok(Table::Invalid);
    }
    if first_item + bot[frames - 1] >= extent.limit {
        return Ok(Table::Invalid);
    }
    let starts: Vec<u64> = bot.iter().map(|&offset| first_item + offset).collect();
    Ok(match validate_starts(source, extent, &starts, walk)? {
        Some(tail) => Table::Valid(TableSpans {
            method: FrameIndexMethod::Bot,
            starts,
            tail,
        }),
        None => Table::Invalid,
    })
}

/// The EOT and its lengths, when both are present with one entry per frame.
pub(super) fn extended_offset_table(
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

/// Strictly increasing starts inside the value, item tags at the first, middle and last (each
/// followed by a frame start marker, for codecs that have one: an item-aligned start that isn't
/// a frame's first fragment would otherwise pass, and fail later as a codec error), and a walk
/// of the last frame's items that ends at the delimiter (or the end of a truncated source).
/// `None` when any check fails.
///
/// In a prefix, the same for those of the starts that are there: a table that fails is dropped
/// in the whole file too. Until the last frame's end is there, the frames listed are those up
/// to where the table and the fragments (`walk`, only in a prefix) part ([`agreed_frames`]).
fn validate_starts<R: Read + Seek + ?Sized>(
    source: &mut R,
    extent: Extent,
    starts: &[u64],
    walk: Option<&Walk>,
) -> Result<Option<Tail>, ReadError> {
    let n = starts.len();
    if n == 0 || starts.windows(2).any(|w| w[1] <= w[0]) || starts[n - 1] >= extent.limit {
        return Ok(None);
    }
    let missing = |i: usize| extent.missing(starts[i], CONFIRM);
    for i in [0, n / 2, n - 1] {
        if missing(i).is_some() {
            continue;
        }
        let bytes = read_at(source, extent.there, starts[i], 16)?;
        if !matches!(parse_item_header(&bytes), Some((ITEM, _))) {
            return Ok(None);
        }
        if extent.start_markers {
            let marked = bytes
                .get(8..16)
                .and_then(|head| <&[u8; 8]>::try_from(head).ok())
                .is_some_and(starts_frame);
            if !marked {
                return Ok(None);
            }
        }
    }
    let seen = starts.partition_point(|&start| extent.missing(start, CONFIRM).is_none());
    let need = if seen < n {
        missing(seen)
    } else {
        let tail = match walk.and_then(|walk| walk.from(starts[n - 1])) {
            Some(tail) => tail,
            None => Walker::new(source, extent, SMALL_REFILL).walk(
                starts[n - 1],
                Vec::new(),
                false,
                0,
            )?,
        };
        if tail.malformed {
            return Ok(None);
        }
        if tail.need.is_none() {
            return Ok(Some(Tail::Last(tail)));
        }
        tail.need
    };
    let (frames, fragments) = walk.map_or((0, 0), |walk| agreed_frames(&walk.fragments, starts));
    Ok(Some(Tail::Cut {
        frames,
        fragments,
        need: need.unwrap_or(extent.limit),
    }))
}

/// The bytes that show a fragment's start: its item header and the first 8 of its value.
const CONFIRM: u64 = 16;

/// How many frames from the first `fragments` and the table's `starts` agree on, and how many
/// fragments those have: every start is a fragment that opens a frame, and no fragment
/// in between opens one. A frame counts once the next one's start is seen.
fn agreed_frames(fragments: &[Fragment], starts: &[u64]) -> (usize, u64) {
    let mut opened: usize = 0;
    let mut last = (0, 0);
    for (i, fragment) in fragments.iter().enumerate() {
        let at_start = starts.get(opened) == Some(&fragment.offset);
        if at_start != fragment.opens || (i == 0 && !at_start) {
            break;
        }
        if at_start {
            last = (opened, i as u64);
            opened += 1;
        }
    }
    last
}

/// What is kept of a fragment for grouping.
struct Fragment {
    offset: u64,
    length: u32,
    /// It starts a frame, by the codec's [`FrameStart`].
    opens: bool,
}

impl Fragment {
    /// The fragment at `offset`, from its item header and what is there of its first 8 bytes.
    fn parse(bytes: &[u8], offset: u64, start: Option<FrameStart>) -> Option<Self> {
        let (ITEM, length) = parse_item_header(bytes)? else {
            return None;
        };
        let mut head = [0u8; 8];
        for (to, &from) in head.iter_mut().zip(&bytes[8..]) {
            *to = from;
        }
        (length != u32::MAX).then(|| Self {
            offset,
            length,
            opens: start.is_some_and(|start| start.opens(length, &head)),
        })
    }

    fn end(&self) -> u64 {
        self.offset + 8 + u64::from(self.length)
    }
}

struct Walk {
    /// The first `keep` fragments.
    fragments: Vec<Fragment>,
    /// Every fragment walked.
    count: u64,
    /// The end of the last fragment walked.
    last_end: Option<u64>,
    /// Offset of the sequence delimiter item (or the defined-length value's end), when reached.
    end: Option<u64>,
    /// The bytes it needs to go on, when it stopped where the prefix ends.
    need: Option<u64>,
    /// Stopped at something that is neither an item nor the delimiter (not the source's end).
    malformed: bool,
}

impl Walk {
    /// The same walk begun at the fragment at `pos`, when it is one (its `fragments` left out).
    fn from(&self, pos: u64) -> Option<Walk> {
        let at = self
            .fragments
            .binary_search_by_key(&pos, |fragment| fragment.offset)
            .ok()?;
        Some(Walk {
            fragments: Vec::new(),
            count: self.count - at as u64,
            ..*self
        })
    }
}

/// How many fragments of a [`FrameIndex::resume`] are read again to check it, at most.
pub(crate) const RESUME_SAMPLES: usize = 32;

/// FNV-1a over what the fragments of a resume belong to: the header, and where the items are.
pub(crate) fn resume_key(header: &[u8], first_item: u64, limit: u64) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325;
    for &byte in header
        .iter()
        .chain(&first_item.to_le_bytes())
        .chain(&limit.to_le_bytes())
    {
        hash = hash_step(hash, u32::from(byte));
    }
    hash
}

fn hash_step(hash: u64, word: u32) -> u64 {
    (hash ^ u64::from(word)).wrapping_mul(0x0000_0100_0000_01b3)
}

/// The fragments as numbers: a checksum over `key` and the rest (2 words), each length, then one
/// bit per fragment that starts a frame.
fn resume_data(key: u64, fragments: &[Fragment]) -> Option<Vec<u32>> {
    if fragments.is_empty() {
        return None;
    }
    let mut data: Vec<u32> = Vec::new();
    data.extend(fragments.iter().map(|fragment| fragment.length));
    data.extend(fragments.chunks(32).map(|chunk| {
        chunk
            .iter()
            .enumerate()
            .fold(0, |bits, (i, f)| bits | (u32::from(f.opens) << i))
    }));
    Some(seal_resume(key, data))
}

pub(crate) fn seal_resume(key: u64, data: Vec<u32>) -> Vec<u32> {
    let sum = data.iter().copied().fold(key, hash_step);
    [vec![sum as u32, (sum >> 32) as u32], data].concat()
}

/// The fragments in `resume` that are there, or none when it isn't this file's: its checksum
/// (which covers the header and the place of the items), the bounds of every fragment, and the
/// item headers of a sample of them must fit.
fn known_fragments<R: Read + Seek + ?Sized>(
    source: &mut R,
    extent: Extent,
    first_item: u64,
    key: u64,
    resume: &[u32],
) -> Result<Vec<Fragment>, ReadError> {
    let Some((sum, data)) = resume.split_at_checked(2) else {
        return Ok(Vec::new());
    };
    // 32 lengths to a word of bits.
    let count = data.len() - data.len().div_ceil(33);
    let expected = data.iter().copied().fold(key, hash_step);
    if count > extent.keep || (sum[0], sum[1]) != (expected as u32, (expected >> 32) as u32) {
        return Ok(Vec::new());
    }
    let (lengths, bits) = data.split_at(count);
    let mut fragments = Vec::with_capacity(count);
    let mut pos = first_item;
    for (i, &length) in lengths.iter().enumerate() {
        if pos.saturating_add(8) > extent.limit || extent.missing(pos, CONFIRM).is_some() {
            // Past what is there now: a resume of a longer prefix.
            break;
        }
        let fragment = Fragment {
            offset: pos,
            length,
            opens: bits[i / 32] >> (i % 32) & 1 == 1,
        };
        pos = fragment.end();
        fragments.push(fragment);
    }
    let step = fragments.len().div_ceil(RESUME_SAMPLES).max(1);
    for fragment in fragments.iter().rev().step_by(step) {
        let bytes = read_at(source, extent.there, fragment.offset, CONFIRM as usize)?;
        let found = Fragment::parse(&bytes, fragment.offset, extent.frame_start);
        if !found.is_some_and(|f| f.length == fragment.length && f.opens == fragment.opens) {
            return Ok(Vec::new());
        }
    }
    Ok(fragments)
}

/// Windowed reads over an encapsulated value: a refill reads `window` bytes at the position
/// asked for, or [`SMALL_REFILL`] bytes right after a fragment longer than the window was
/// skipped. With `extent.narrow`, only what was asked for, or such a block after a small
/// fragment ([`NARROW_BLOCKS`]). Never reads past `extent.there`.
struct Walker<'a, R: ?Sized> {
    source: &'a mut R,
    extent: Extent,
    window: usize,
    buf: Vec<u8>,
    buf_start: u64,
}

impl<'a, R: Read + Seek + ?Sized> Walker<'a, R> {
    fn new(source: &'a mut R, extent: Extent, window: usize) -> Self {
        Self {
            source,
            extent,
            window,
            buf: Vec::new(),
            buf_start: 0,
        }
    }

    /// Up to `len` bytes at `pos` (fewer only where the bytes that are there end).
    fn bytes_at(&mut self, pos: u64, len: usize, refill: usize) -> Result<&[u8], ReadError> {
        let limit = self.extent.there;
        let available = limit.saturating_sub(pos).min(len as u64) as usize;
        let buf_end = self.buf_start + self.buf.len() as u64;
        if pos < self.buf_start || pos + available as u64 > buf_end {
            self.buf = read_at(self.source, limit, pos, refill.max(len))?;
            self.buf_start = pos;
        }
        let start = (pos - self.buf_start) as usize;
        let end = (start + available).min(self.buf.len());
        Ok(&self.buf[start..end])
    }

    /// Walk item headers from `pos` to the sequence delimiter (or the defined end), counting
    /// every fragment and keeping the first `keep` (with, when `heads`, whether they start a
    /// frame). `known`: the first ones from `pos` on, when they needn't be read.
    fn walk(
        &mut self,
        mut pos: u64,
        known: Vec<Fragment>,
        heads: bool,
        keep: usize,
    ) -> Result<Walk, ReadError> {
        let mut walk = Walk {
            count: known.len() as u64,
            last_end: known.last().map(Fragment::end),
            fragments: known,
            end: None,
            need: None,
            malformed: false,
        };
        pos = walk.last_end.unwrap_or(pos);
        let mut refill = if self.extent.narrow { 0 } else { self.window };
        let want = if heads { 16 } else { 8 };
        let extent = self.extent;
        let Extent {
            limit, defined_end, ..
        } = extent;
        loop {
            if walk.count > 0 && pos > limit {
                walk.need = extent.missing(limit, 0);
                return Ok(walk);
            }
            if heads && walk.count > keep as u64 && extent.there < limit {
                // Too many to group: the rest of a prefix doesn't change that.
                walk.need = Some(limit);
                return Ok(walk);
            }
            if defined_end == Some(pos) {
                // The last fragment's value may still be cut off.
                walk.need = extent.missing(pos, 0);
                walk.end = walk.need.is_none().then_some(pos);
                return Ok(walk);
            }
            walk.need = extent.missing(pos, 8);
            if walk.need.is_some() {
                return Ok(walk);
            }
            let bytes = self.bytes_at(pos, want, refill)?;
            let Some((tag, length)) = parse_item_header(bytes) else {
                // The source ends inside an item header (or the defined value doesn't end on
                // an item boundary).
                walk.malformed = bytes.len() >= 8;
                return Ok(walk);
            };
            if tag == SEQUENCE_DELIMITER && defined_end.is_none() {
                walk.end = Some(pos);
                return Ok(walk);
            }
            if tag != ITEM || length == u32::MAX {
                walk.malformed = true;
                return Ok(walk);
            }
            walk.need = extent.missing(pos, want as u64);
            if walk.need.is_some() {
                return Ok(walk);
            }
            let start = extent.frame_start.filter(|_| heads);
            let Some(fragment) = Fragment::parse(bytes, pos, start) else {
                walk.malformed = true;
                return Ok(walk);
            };
            let next = fragment.end();
            walk.count += 1;
            walk.last_end = Some(next);
            if walk.fragments.len() < keep {
                walk.fragments.push(fragment);
            }
            let length = length as usize;
            refill = if extent.narrow {
                if length <= NARROW_BLOCKS {
                    SMALL_REFILL
                } else {
                    0
                }
            } else if length > self.window {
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

/// Up to `len` bytes at `pos`: fewer only when `limit` (the end of the source or of the value)
/// comes first. Allocates no more than what lies before `limit`.
fn read_at<R: Read + Seek + ?Sized>(
    source: &mut R,
    limit: u64,
    pos: u64,
    len: usize,
) -> Result<Vec<u8>, ReadError> {
    let len = limit.saturating_sub(pos).min(len as u64) as usize;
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

pub(super) fn pixel_facts(
    object: &DefaultDicomObject,
    uid: String,
    encapsulated: bool,
) -> PixelFacts {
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
        byte_swapped: false,
        overlay_in_pixels: has_embedded_overlay(object),
    }
}

fn frame_values(object: &DefaultDicomObject, pixel: &PixelFacts, frames: usize) -> FrameValues {
    let mut values = FrameValues {
        slope: Vec::new(),
        intercept: Vec::new(),
        window_center: Vec::new(),
        window_width: Vec::new(),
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
