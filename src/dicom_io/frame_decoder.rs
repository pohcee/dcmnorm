//! `FrameDecoder`: one frame's bytes (a span from [`index_frames`](super::index_frames)) decoded
//! straight into a caller's buffer - grey frames as stored values (u16, or i16 sign-extended from
//! BitsStored), colour frames as RGBA8 - without building a DICOM object per frame. Rescale,
//! VOI and ICC are not applied: they travel beside the frame (`FrameValues`, the router).
//!
//! The values are the ones today's whole-object path (`render.rs`
//! `decode_frame_grayscale_values` / `decode_frame_texture_rgb_values`) produces: the same
//! codecs, the same masking and sign extension, the same YBR conversion.
//!
//! [`single_frame_part10`] wraps one span as a one-frame Part 10 object, for the frames the
//! decoder turns down (the legacy route).

use std::borrow::Cow;
use std::fmt;

use dcmnorm_core::header::Length;
use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_encoding::adapters::{PixelDataObject, PixelDataReader, RawPixelData};
use dcmnorm_encoding::transfer_syntax::{Codec, Endianness, TransferSyntaxIndex};
use dcmnorm_jpeg2000::codestream::{self as j2k_codestream, Defect};
use dcmnorm_jpeg2000::htj2k::{self, DecodeIntoError};
use dcmnorm_object::{OpenFileOptions, ReadPreamble};
use dcmnorm_transcode::TransferSyntaxRegistry;

use super::deep_samples::{self, Declared};
use super::frame_index::PixelFacts;
use super::io::{
    holds_native_frames, is_htj2k_transfer_syntax, is_jpeg2000_transfer_syntax,
    is_jpeg_ls_transfer_syntax, is_mpeg_transfer_syntax, normalize_transfer_syntax_uid,
};
use super::jpeg_ls;
use super::render::{maybe_repair_zeroed_lower_half_chroma, ybr_rct_to_rgb, ybr_to_rgb};

/// How [`FrameDecoder::decode_into`] lays out a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameSampleFormat {
    /// Grey, PixelRepresentation 0: little-endian u16 stored values, masked to BitsStored.
    Uint16,
    /// Grey, PixelRepresentation 1: little-endian i16 stored values, sign-extended from
    /// BitsStored.
    Int16,
    /// Colour: R, G, B, A (255) bytes per pixel.
    Rgba8,
}

/// Why a frame wasn't decoded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FrameDecodeError {
    /// The decoder doesn't handle this layout; the caller takes the legacy route. One of
    /// `"bits_allocated"`, `"samples_per_pixel"`, `"photometric"`, `"transfer_syntax"`,
    /// `"byteswapped"` (an odd-sized byte-swapped 8-bit frame) or (from
    /// `decode_into`) `"codestream_mismatch"`: a JPEG 2000 codestream with another number of components than
    /// SamplesPerPixel (but see [`FrameDecoder::warning`], `"color_order_uncertain"`), or with samples deeper than BitsAllocated.
    Unsupported(&'static str),
    /// The span isn't one frame's bytes.
    BadSpan(String),
    /// `out` isn't [`FrameDecoder::frame_bytes`] long.
    OutputSize { expected: usize, actual: usize },
    /// The codec failed.
    Codec(String),
}

impl fmt::Display for FrameDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameDecodeError::Unsupported(reason) => write!(f, "unsupported: {reason}"),
            FrameDecodeError::BadSpan(detail) => write!(f, "bad frame span: {detail}"),
            FrameDecodeError::OutputSize { expected, actual } => {
                write!(f, "output size {actual}, expected {expected}")
            }
            FrameDecodeError::Codec(message) => write!(f, "decode failed: {message}"),
        }
    }
}

impl std::error::Error for FrameDecodeError {}

/// The header attributes a registry codec reads, for [`SingleFramePixelDataObject`].
pub(crate) struct FrameDecodeMeta {
    pub(crate) transfer_syntax_uid: String,
    pub(crate) rows: u16,
    pub(crate) cols: u16,
    pub(crate) samples_per_pixel: u16,
    pub(crate) bits_allocated: u16,
    pub(crate) bits_stored: u16,
    pub(crate) photometric_interpretation: Option<String>,
    /// What the header said, if `bits_stored` was raised for frames that may be deeper (`deep_samples`): only
    /// while a file is received.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) raised_from: Option<Declared>,
}

/// Lightweight single-frame view implementing [`PixelDataObject`] for registry adapters so a
/// single frame's codestream can be decoded without materializing the full multi-frame object.
pub(crate) struct SingleFramePixelDataObject<'a> {
    pub(crate) meta: &'a FrameDecodeMeta,
    pub(crate) codestream: &'a [u8],
}

impl PixelDataObject for SingleFramePixelDataObject<'_> {
    fn transfer_syntax_uid(&self) -> &str {
        &self.meta.transfer_syntax_uid
    }
    fn rows(&self) -> Option<u16> {
        Some(self.meta.rows)
    }
    fn cols(&self) -> Option<u16> {
        Some(self.meta.cols)
    }
    fn samples_per_pixel(&self) -> Option<u16> {
        Some(self.meta.samples_per_pixel)
    }
    fn bits_allocated(&self) -> Option<u16> {
        Some(self.meta.bits_allocated)
    }
    fn bits_stored(&self) -> Option<u16> {
        Some(self.meta.bits_stored)
    }
    fn photometric_interpretation(&self) -> Option<&str> {
        self.meta.photometric_interpretation.as_deref()
    }
    fn number_of_frames(&self) -> Option<u32> {
        Some(1)
    }
    fn number_of_fragments(&self) -> Option<u32> {
        Some(1)
    }
    fn fragment(&self, fragment: usize) -> Option<Cow<'_, [u8]>> {
        (fragment == 0).then_some(Cow::Borrowed(self.codestream))
    }
    fn offset_table(&self) -> Option<Cow<'_, [u32]>> {
        Some(Cow::Borrowed(&[0]))
    }
    fn raw_pixel_data(&self) -> Option<RawPixelData> {
        Some(RawPixelData {
            fragments: std::iter::once(self.codestream.to_vec()).collect(),
            offset_table: std::iter::once(0).collect(),
        })
    }
}

type Reader = dyn PixelDataReader + Send + Sync;

/// A `'static` registry handle, so the decoder can keep the codec it looked up.
static REGISTRY: TransferSyntaxRegistry = TransferSyntaxRegistry;

const ITEM: Tag = Tag(0xFFFE, 0xE000);

/// Which codec a transfer syntax decodes with here.
#[derive(Clone, Copy)]
enum Kind {
    Native {
        big_endian: bool,
    },
    JpegLs,
    /// HTJ2K: `htj2k::decode_into`, the registry reader when the layout doesn't match.
    Htj2k(&'static Reader),
    Registry(&'static Reader),
}

fn kind(uid: &str) -> Option<Kind> {
    let uid = normalize_transfer_syntax_uid(uid);
    if is_mpeg_transfer_syntax(uid) {
        return None;
    }
    if is_jpeg_ls_transfer_syntax(uid) {
        return cfg!(feature = "jpeg-ls-codec").then_some(Kind::JpegLs);
    }
    let ts = REGISTRY.get(uid)?;
    match ts.codec() {
        Codec::None if !ts.is_encapsulated_pixel_data() => Some(Kind::Native {
            big_endian: ts.endianness() == Endianness::Big,
        }),
        Codec::EncapsulatedPixelData(Some(reader), _) => {
            let reader: &'static Reader = reader.as_ref();
            Some(if is_htj2k_transfer_syntax(uid) {
                Kind::Htj2k(reader)
            } else {
                Kind::Registry(reader)
            })
        }
        _ => None,
    }
}

/// Whether [`FrameDecoder`] handles frames with these facts; the reason when it doesn't (see
/// [`FrameDecodeError::Unsupported`]). A J2K/HTJ2K codestream that disagrees with the facts is
/// only found by decoding (`"codestream_mismatch"`).
pub fn frame_decoder_support(facts: &PixelFacts) -> Result<(), &'static str> {
    if !matches!(facts.bits_allocated, 8 | 16) {
        return Err("bits_allocated");
    }
    let photometric = facts.photometric_interpretation.as_str();
    match facts.samples_per_pixel {
        1 => {
            if !matches!(photometric, "MONOCHROME1" | "MONOCHROME2") {
                return Err("photometric");
            }
        }
        3 => {
            if facts.bits_allocated != 8 {
                return Err("bits_allocated");
            }
            // YBR_FULL_422 only from codecs that hand back RGB: RLE, and JPEG 2000 without the
            // MCT (unknown until decoding), keep the subsampled YBR, which has no interleaved
            // three-sample form here. The legacy route takes those, including YBR_FULL_422-labelled
            // J2K/HTJ2K that does use the MCT (the decoder would hand back RGB): an unusual
            // combination that only loses the fast path, not correctness.
            let uid = normalize_transfer_syntax_uid(&facts.transfer_syntax_uid);
            // Decoded color is taken for interleaved RGB below, which these need not be.
            if holds_native_frames(uid) {
                return Err("photometric");
            }
            let ybr_422_kept =
                uid == dcmnorm_dictionary::uids::RLE_LOSSLESS || is_jpeg2000_transfer_syntax(uid);
            let supported = matches!(photometric, "RGB" | "YBR_FULL" | "YBR_RCT" | "YBR_ICT")
                || (photometric == "YBR_FULL_422" && facts.encapsulated && !ybr_422_kept);
            if !supported || facts.planar_configuration > 1 {
                return Err("photometric");
            }
        }
        _ => return Err("samples_per_pixel"),
    }
    if facts.byte_swapped
        && (u64::from(facts.rows) * u64::from(facts.columns) * u64::from(facts.samples_per_pixel))
            % 2
            == 1
    {
        // The frame's last sample shares a word with the next frame's (or the padding).
        return Err("byteswapped");
    }
    match kind(&facts.transfer_syntax_uid) {
        Some(Kind::Native { .. }) if facts.encapsulated => Err("transfer_syntax"),
        Some(_) => Ok(()),
        None => Err("transfer_syntax"),
    }
}

/// One encapsulated frame of one-bit pixels, still packed (the first pixel in the lowest bit). Only
/// from the transfer syntaxes that hold native frames: the image codecs here have no one-bit form.
pub(super) fn decode_one_bit_frame(
    facts: &PixelFacts,
    span: &[u8],
) -> Result<Vec<u8>, FrameDecodeError> {
    if !holds_native_frames(&facts.transfer_syntax_uid) {
        return Err(FrameDecodeError::Unsupported("bits_allocated"));
    }
    let Some(Kind::Registry(reader)) = kind(&facts.transfer_syntax_uid) else {
        return Err(FrameDecodeError::Unsupported("transfer_syntax"));
    };
    let codestream = span_items(span)?.concat();
    let meta = FrameDecodeMeta {
        transfer_syntax_uid: normalize_transfer_syntax_uid(&facts.transfer_syntax_uid).to_owned(),
        rows: facts.rows,
        cols: facts.columns,
        samples_per_pixel: facts.samples_per_pixel,
        bits_allocated: facts.bits_allocated,
        bits_stored: facts.bits_stored,
        photometric_interpretation: Some(facts.photometric_interpretation.clone()),
        raised_from: None,
    };
    let view = SingleFramePixelDataObject {
        meta: &meta,
        codestream: &codestream,
    };
    let mut packed = Vec::new();
    reader
        .decode_frame(&view, 0, &mut packed)
        .map_err(|error| FrameDecodeError::Codec(error.to_string()))?;
    Ok(packed)
}

/// Decodes frames of one source (one set of [`PixelFacts`]); keeps a scratch buffer between
/// frames.
pub struct FrameDecoder {
    kind: Kind,
    meta: FrameDecodeMeta,
    format: FrameSampleFormat,
    pixels: usize,
    /// Bytes of a native frame.
    native_len: usize,
    photometric: String,
    planar_configuration: u16,
    grey: GreyFix,
    is_jpeg2000: bool,
    is_rle: bool,
    /// Native 8-bit samples swapped within 16-bit words ([`PixelFacts::byte_swapped`]).
    byte_swapped: bool,
    scratch: Vec<u8>,
    /// What the header says; `meta` and `grey` have the depth of the frame's codestream if that is greater.
    declared_bits_stored: u16,
    /// What the samples of JPEG and JPEG-LS are held against: they may be deeper.
    declared: Option<Declared>,
    warning: Option<Defect>,
}

/// Masking to BitsStored and sign extension from it, as `render.rs decode_grayscale_values`
/// does.
#[derive(Clone, Copy)]
struct GreyFix {
    mask: u16,
    shift: u32,
    signed: bool,
}

impl GreyFix {
    fn new(bits_stored: u16, signed: bool) -> Self {
        let bits = u32::from(bits_stored.min(16));
        Self {
            mask: if bits >= 16 {
                u16::MAX
            } else {
                ((1u32 << bits) - 1) as u16
            },
            shift: 16 - bits,
            signed,
        }
    }

    #[inline]
    fn apply(self, raw: u16) -> u16 {
        let value = raw & self.mask;
        if self.signed {
            (((value << self.shift) as i16) >> self.shift) as u16
        } else {
            value
        }
    }
}

impl FrameDecoder {
    /// The largest frame (`frame_bytes`) the native bindings decode: `i32::MAX` bytes, the
    /// most a Java `byte[]` holds. Over 64-bit addresses `new` allows up to 65535 * 65535 * 4
    /// bytes (17 GB), a size a 2 KB header can claim; allocating that aborts the process
    /// where memory isn't overcommitted.
    pub const MAX_NATIVE_FRAME_BYTES: usize = i32::MAX as usize;

    /// [`FrameDecoder::new`], refusing a frame of more than `max_frame_bytes` output bytes
    /// with `Codec("frame too large ...")` before anything is allocated.
    pub fn with_max_frame_bytes(
        facts: &PixelFacts,
        max_frame_bytes: usize,
    ) -> Result<FrameDecoder, FrameDecodeError> {
        let decoder = FrameDecoder::new(facts)?;
        let bytes = decoder.frame_bytes();
        if bytes > max_frame_bytes {
            return Err(FrameDecodeError::Codec(format!(
                "frame too large: {} x {} decodes to {bytes} bytes; the limit is {max_frame_bytes}",
                facts.columns, facts.rows
            )));
        }
        Ok(decoder)
    }

    pub fn new(facts: &PixelFacts) -> Result<FrameDecoder, FrameDecodeError> {
        frame_decoder_support(facts).map_err(FrameDecodeError::Unsupported)?;
        let kind = kind(&facts.transfer_syntax_uid)
            .ok_or(FrameDecodeError::Unsupported("transfer_syntax"))?;
        let too_large = || FrameDecodeError::Codec("frame too large".to_owned());
        let pixels = usize::try_from(u64::from(facts.rows) * u64::from(facts.columns))
            .map_err(|_| too_large())?;
        let colour = facts.samples_per_pixel == 3;
        let out_per_pixel = if colour { 4 } else { 2 };
        pixels.checked_mul(out_per_pixel).ok_or_else(too_large)?;
        let native_len = pixels
            .checked_mul(usize::from(facts.samples_per_pixel))
            .and_then(|n| n.checked_mul(usize::from(facts.bits_allocated / 8)))
            .ok_or_else(too_large)?;
        // An absent BitsStored reads as 0 in the facts; render.rs defaults it to BitsAllocated.
        let bits_stored = if facts.bits_stored == 0 {
            facts.bits_allocated
        } else {
            facts.bits_stored
        };
        let signed = facts.pixel_representation == 1;
        let format = match (colour, signed) {
            (true, _) => FrameSampleFormat::Rgba8,
            (false, true) => FrameSampleFormat::Int16,
            (false, false) => FrameSampleFormat::Uint16,
        };
        let uid = normalize_transfer_syntax_uid(&facts.transfer_syntax_uid).to_owned();
        Ok(FrameDecoder {
            kind,
            format,
            pixels,
            native_len,
            photometric: facts.photometric_interpretation.clone(),
            planar_configuration: facts.planar_configuration,
            grey: GreyFix::new(bits_stored, signed),
            is_jpeg2000: is_jpeg2000_transfer_syntax(&uid),
            is_rle: uid == dcmnorm_dictionary::uids::RLE_LOSSLESS,
            byte_swapped: facts.byte_swapped && matches!(kind, Kind::Native { .. }),
            meta: FrameDecodeMeta {
                transfer_syntax_uid: uid,
                rows: facts.rows,
                cols: facts.columns,
                samples_per_pixel: facts.samples_per_pixel,
                bits_allocated: facts.bits_allocated,
                bits_stored,
                photometric_interpretation: Some(facts.photometric_interpretation.clone()),
                raised_from: None,
            },
            scratch: Vec::new(),
            declared_bits_stored: bits_stored,
            declared: Some(Declared {
                bits_allocated: facts.bits_allocated,
                bits_stored,
                signed,
            })
            .filter(|declared| {
                declared.has_room()
                    && !facts.overlay_in_pixels
                    && deep_samples::is_jpeg_or_jpegls_transfer_syntax(&facts.transfer_syntax_uid)
            }),
            warning: None,
        })
    }

    /// What was wrong with the last frame given to [`Self::decode_into`], which decoded it nevertheless:
    /// - `"end_marker_missing"`: its JPEG 2000 codestream lacks only the end marker (EOC). Its samples are right.
    /// - `"bit_depth_uncertain"`: its JPEG 2000, JPEG or JPEG-LS codestream has deeper samples than BitsStored says, and
    ///   some of them need the greater depth. They are given as the codestream has them (PS3.5 8.2.4), but the header,
    ///   its window included, may be about other values. Nothing is said when all samples fit in BitsStored: then both
    ///   agree.
    /// - `"color_order_uncertain"`: the header says RGB with three samples of 8 bits, and the JPEG 2000 codestream has one
    ///   of 24 bits. Red is taken from the high byte, but red and blue may be swapped. Nothing is said of a frame in which
    ///   the three are equal in every pixel: it looks the same either way.
    /// - `"completeness_unknown"`: whether its JPEG 2000 image data is all there couldn't be told.
    /// - `"image_data_missing"`: part of its JPEG 2000 image data isn't there. It has less detail than it should, or
    ///   blank parts, and nothing in the samples tells: say so wherever it is shown. A codestream that is cut off gives
    ///   this too, if a tile-part of it is there in full.
    pub fn warning(&self) -> Option<&'static str> {
        self.warning.map(Defect::as_str)
    }

    /// [`Self::warning`].
    pub(super) fn defect(&self) -> Option<Defect> {
        self.warning
    }

    pub fn sample_format(&self) -> FrameSampleFormat {
        self.format
    }

    /// `rows * cols * (2 | 4)`: the length `decode_into` wants.
    pub fn frame_bytes(&self) -> usize {
        match self.format {
            FrameSampleFormat::Rgba8 => self.pixels * 4,
            _ => self.pixels * 2,
        }
    }

    fn colour(&self) -> bool {
        self.format == FrameSampleFormat::Rgba8
    }

    /// Decode one frame's `span` (as `index_frames` gives it: native bytes, or whole items from
    /// the frame's first item tag) into `out`.
    pub fn decode_into(&mut self, span: &[u8], out: &mut [u8]) -> Result<(), FrameDecodeError> {
        self.warning = None;
        if out.len() != self.frame_bytes() {
            return Err(FrameDecodeError::OutputSize {
                expected: self.frame_bytes(),
                actual: out.len(),
            });
        }
        match self.kind {
            Kind::Native { big_endian } => self.decode_native(span, big_endian, out),
            _ => self.decode_encapsulated(span, out),
        }
    }

    fn decode_native(
        &mut self,
        span: &[u8],
        big_endian: bool,
        out: &mut [u8],
    ) -> Result<(), FrameDecodeError> {
        if span.len() != self.native_len {
            return Err(FrameDecodeError::BadSpan(format!(
                "{} bytes, a native frame is {}",
                span.len(),
                self.native_len
            )));
        }
        if self.byte_swapped {
            // Undo the OW word swap into the scratch copy, then decode that.
            let mut scratch = std::mem::take(&mut self.scratch);
            scratch.clear();
            scratch.extend_from_slice(span);
            for word in scratch.as_chunks_mut::<2>().0 {
                word.swap(0, 1);
            }
            let result = self.decode_native_samples(&mut scratch, big_endian, out);
            self.scratch = scratch;
            return result;
        }
        if !self.colour() {
            return write_grey(span, self.meta.bits_allocated, big_endian, self.grey, out);
        }
        let ybr = ybr_kind(&self.photometric);
        if ybr.is_some() && self.planar_configuration == 0 {
            // The chroma repair needs a mutable copy.
            let mut scratch = std::mem::take(&mut self.scratch);
            scratch.clear();
            scratch.extend_from_slice(span);
            let result = self.write_colour(&mut scratch, &self.photometric, 0, out);
            self.scratch = scratch;
            return result;
        }
        write_rgba(
            span,
            self.pixels,
            ybr_or_rgb(&self.photometric)?,
            self.planar_configuration,
            out,
        )
    }

    /// A native frame already in a mutable buffer (the byte-swap copy).
    fn decode_native_samples(
        &self,
        samples: &mut [u8],
        big_endian: bool,
        out: &mut [u8],
    ) -> Result<(), FrameDecodeError> {
        if !self.colour() {
            return write_grey(
                samples,
                self.meta.bits_allocated,
                big_endian,
                self.grey,
                out,
            );
        }
        self.write_colour(samples, &self.photometric, self.planar_configuration, out)
    }

    fn decode_encapsulated(&mut self, span: &[u8], out: &mut [u8]) -> Result<(), FrameDecodeError> {
        let items = span_items(span)?;
        let mut codestream: Cow<'_, [u8]> = match items.as_slice() {
            [one] => Cow::Borrowed(one),
            many => Cow::Owned(many.concat()),
        };

        let mut uses_mct = None;
        let mut packed = false;
        if self.is_jpeg2000 {
            if let Some(located) = j2k_codestream::locate(&codestream) {
                let mut depth = self.declared_bits_stored;
                if let Some(siz) = j2k_codestream::read_siz(located.codestream) {
                    let precision = u16::from(siz.max_precision());
                    packed = siz.packs_rgb(
                        self.meta.samples_per_pixel,
                        self.meta.bits_allocated,
                        Some(&self.photometric),
                    );
                    if !packed {
                        if siz.components() != self.meta.samples_per_pixel
                            || precision > self.meta.bits_allocated
                        {
                            return Err(FrameDecodeError::Unsupported("codestream_mismatch"));
                        }
                        // Masking to fewer bits than the codestream has would change the values
                        // (pohcee/dcmnorm#29).
                        depth = depth.max(precision);
                    }
                }
                self.set_depth(depth);
                uses_mct = j2k_codestream::uses_mct(located.codestream);
                self.warning = j2k_codestream::defect(located.codestream);
            }
            if let Some(left) = j2k_codestream::whole_part_of_cut_off(&codestream) {
                codestream = Cow::Owned(left);
            }
        }

        if self.declared.is_some() {
            // Of this frame alone: see `settle_depth`.
            self.set_depth(self.declared_bits_stored);
        }
        let mut scratch = std::mem::take(&mut self.scratch);
        let result = self.decode_codestream(&codestream, uses_mct, &mut scratch, out);
        self.scratch = scratch;
        if result.is_err() {
            self.warning = None;
        } else if self.meta.bits_stored > self.declared_bits_stored
            && self.exceeds_declared_bits(out)
        {
            self.warning = self.warning.max(Some(Defect::BitDepthUncertain));
        } else if packed
            && out
                .as_chunks::<4>()
                .0
                .iter()
                .any(|&[red, green, blue, _]| red != green || green != blue)
        {
            self.warning = self.warning.max(Some(Defect::ColorOrderUncertain));
        }
        result
    }

    fn set_depth(&mut self, bits: u16) {
        self.meta.bits_stored = bits;
        self.grey = GreyFix::new(bits, self.grey.signed);
    }

    /// Takes the precision of a JPEG or JPEG-LS codestream for the depth if its decoded samples need it.
    fn settle_depth(&mut self, codestream: &[u8], decoded: &[u8]) {
        if let Some(declared) = self.declared {
            self.set_depth(declared.depth(decoded, deep_samples::precision(codestream)));
        }
    }

    /// Whether a decoded sample doesn't fit in the BitsStored of the header.
    fn exceeds_declared_bits(&self, out: &[u8]) -> bool {
        let bits = u32::from(self.declared_bits_stored);
        match self.format {
            FrameSampleFormat::Uint16 => {
                let words = out.as_chunks::<2>().0;
                words
                    .iter()
                    .any(|&word| u32::from(u16::from_le_bytes(word)) >> bits != 0)
            }
            FrameSampleFormat::Int16 => {
                let limit = 1i32 << (bits - 1);
                let words = out.as_chunks::<2>().0;
                words
                    .iter()
                    .any(|&word| !(-limit..limit).contains(&i32::from(i16::from_le_bytes(word))))
            }
            FrameSampleFormat::Rgba8 => {
                let pixels = out.as_chunks::<4>().0;
                pixels.iter().any(|pixel| {
                    pixel[..3]
                        .iter()
                        .any(|&value| u32::from(value) >> bits != 0)
                })
            }
        }
    }

    fn decode_codestream(
        &mut self,
        codestream: &[u8],
        uses_mct: Option<bool>,
        scratch: &mut Vec<u8>,
        out: &mut [u8],
    ) -> Result<(), FrameDecodeError> {
        let rows = u32::from(self.meta.rows);
        let cols = u32::from(self.meta.cols);
        let mut owned;
        let decoded: &mut Vec<u8> = match self.kind {
            Kind::Native { .. } => unreachable!("native frames are not encapsulated"),
            Kind::JpegLs => {
                owned = jpeg_ls::decode_jpeg_ls_codestream(codestream, rows, cols)
                    .map_err(FrameDecodeError::Codec)?;
                &mut owned
            }
            Kind::Registry(reader) => {
                self.registry_decode(reader, codestream, scratch)?;
                scratch
            }
            Kind::Htj2k(reader) => {
                let raw = j2k_codestream::locate(codestream)
                    .map(|located| located.codestream)
                    .unwrap_or(codestream);
                let bytes_per_sample = u32::from(self.meta.bits_allocated / 8);
                let components = self.meta.samples_per_pixel;
                if !self.colour() && bytes_per_sample == 2 {
                    match htj2k::decode_into(raw, out, 2, components, cols, rows) {
                        Ok(()) => {
                            for sample in out.as_chunks_mut::<2>().0 {
                                *sample =
                                    self.grey.apply(u16::from_le_bytes(*sample)).to_le_bytes();
                            }
                            return Ok(());
                        }
                        Err(DecodeIntoError::LayoutMismatch { .. }) => {
                            self.registry_decode(reader, codestream, scratch)?;
                        }
                        Err(DecodeIntoError::Failed(message)) => {
                            return Err(FrameDecodeError::Codec(message))
                        }
                    }
                } else {
                    scratch.clear();
                    scratch.resize(self.native_len, 0);
                    match htj2k::decode_into(raw, scratch, bytes_per_sample, components, cols, rows)
                    {
                        Ok(()) => {}
                        Err(DecodeIntoError::LayoutMismatch { .. }) => {
                            self.registry_decode(reader, codestream, scratch)?;
                        }
                        Err(DecodeIntoError::Failed(message)) => {
                            return Err(FrameDecodeError::Codec(message))
                        }
                    }
                }
                scratch
            }
        };

        self.settle_depth(codestream, decoded);
        if !self.colour() {
            return write_grey(decoded, self.meta.bits_allocated, false, self.grey, out);
        }
        // What `normalize_decoded_render_attributes` leaves: YBR only from RLE, and from JPEG
        // 2000 that didn't apply the MCT; every other codec hands back RGB. Interleaved.
        let declared = self.photometric.as_str();
        let keeps_ybr = self.is_rle || (self.is_jpeg2000 && uses_mct == Some(false));
        let photometric = if keeps_ybr && declared.starts_with("YBR_") {
            declared
        } else {
            "RGB"
        };
        self.write_colour(decoded, photometric, 0, out)
    }

    fn registry_decode(
        &self,
        reader: &Reader,
        codestream: &[u8],
        dst: &mut Vec<u8>,
    ) -> Result<(), FrameDecodeError> {
        dst.clear();
        let view = SingleFramePixelDataObject {
            meta: &self.meta,
            codestream,
        };
        reader
            .decode_frame(&view, 0, dst)
            .map_err(|error| FrameDecodeError::Codec(error.to_string()))
    }

    /// Interleaved or planar 8-bit colour samples to RGBA, with `render_rgb_frame`'s chroma
    /// repair for interleaved YBR.
    fn write_colour(
        &self,
        samples: &mut [u8],
        photometric: &str,
        planar_configuration: u16,
        out: &mut [u8],
    ) -> Result<(), FrameDecodeError> {
        let colour = ybr_or_rgb(photometric)?;
        if planar_configuration == 0 && colour != Colour::Rgb {
            maybe_repair_zeroed_lower_half_chroma(
                samples,
                usize::from(self.meta.cols),
                usize::from(self.meta.rows),
                colour == Colour::YbrFull,
                colour == Colour::YbrRct,
            );
        }
        write_rgba(samples, self.pixels, colour, planar_configuration, out)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Colour {
    Rgb,
    YbrFull,
    YbrRct,
}

fn ybr_kind(photometric: &str) -> Option<Colour> {
    match photometric {
        "YBR_FULL" | "YBR_ICT" => Some(Colour::YbrFull),
        "YBR_RCT" => Some(Colour::YbrRct),
        _ => None,
    }
}

/// The conversion for a (decoded) photometric; YBR_FULL_422 that a codec left subsampled has
/// no interleaved three-sample form.
fn ybr_or_rgb(photometric: &str) -> Result<Colour, FrameDecodeError> {
    match photometric {
        "RGB" => Ok(Colour::Rgb),
        other => ybr_kind(other).ok_or(FrameDecodeError::Unsupported("photometric")),
    }
}

fn short(actual: usize, expected: usize) -> FrameDecodeError {
    FrameDecodeError::Codec(format!(
        "decoded {actual} bytes, the frame needs {expected}"
    ))
}

/// Stored grey samples (8 or 16 bits, little- or big-endian) to masked / sign-extended
/// little-endian u16 / i16.
fn write_grey(
    src: &[u8],
    bits_allocated: u16,
    big_endian: bool,
    fix: GreyFix,
    out: &mut [u8],
) -> Result<(), FrameDecodeError> {
    let out = out.as_chunks_mut::<2>().0;
    if bits_allocated == 8 {
        if src.len() < out.len() {
            return Err(short(src.len(), out.len()));
        }
        for (dst, &byte) in out.iter_mut().zip(src) {
            *dst = fix.apply(u16::from(byte)).to_le_bytes();
        }
        return Ok(());
    }
    let src = src.as_chunks::<2>().0;
    if src.len() < out.len() {
        return Err(short(src.len() * 2, out.len() * 2));
    }
    for (dst, &pair) in out.iter_mut().zip(src) {
        let raw = if big_endian {
            u16::from_be_bytes(pair)
        } else {
            u16::from_le_bytes(pair)
        };
        *dst = fix.apply(raw).to_le_bytes();
    }
    Ok(())
}

fn write_rgba(
    src: &[u8],
    pixels: usize,
    colour: Colour,
    planar_configuration: u16,
    out: &mut [u8],
) -> Result<(), FrameDecodeError> {
    if src.len() < pixels * 3 {
        return Err(short(src.len(), pixels * 3));
    }
    let convert = |c0: u8, c1: u8, c2: u8| match colour {
        Colour::Rgb => (c0, c1, c2),
        Colour::YbrFull => ybr_to_rgb(c0, c1, c2),
        Colour::YbrRct => ybr_rct_to_rgb(c0, c1, c2),
    };
    let out = out.as_chunks_mut::<4>().0;
    if planar_configuration == 0 {
        for (dst, c) in out.iter_mut().zip(src.as_chunks::<3>().0) {
            let (r, g, b) = convert(c[0], c[1], c[2]);
            *dst = [r, g, b, 255];
        }
    } else {
        let (p0, rest) = src.split_at(pixels);
        let (p1, p2) = rest.split_at(pixels);
        for (i, dst) in out.iter_mut().enumerate() {
            let (r, g, b) = convert(p0[i], p1[i], p2[i]);
            *dst = [r, g, b, 255];
        }
    }
    Ok(())
}

/// The values of the whole items a span consists of, from its first item tag to its end.
pub(super) fn span_items(span: &[u8]) -> Result<Vec<&[u8]>, FrameDecodeError> {
    let bad = |detail: String| Err(FrameDecodeError::BadSpan(detail));
    let mut items = Vec::new();
    let mut pos = 0usize;
    while pos < span.len() {
        let Some(header) = span.get(pos..pos + 8) else {
            return bad(format!(
                "{} bytes left at {pos}, short of an item header",
                span.len() - pos
            ));
        };
        let tag = Tag(
            u16::from_le_bytes([header[0], header[1]]),
            u16::from_le_bytes([header[2], header[3]]),
        );
        let length = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
        if tag != ITEM {
            return bad(format!("{tag} at {pos}, expected an item (FFFE,E000)"));
        }
        let start = pos + 8;
        let Some(end) = start
            .checked_add(length as usize)
            .filter(|&end| end <= span.len())
        else {
            return bad(format!("the item at {pos} runs past the span's end"));
        };
        items.push(&span[start..end]);
        pos = end;
    }
    if items.is_empty() {
        return bad("empty".to_owned());
    }
    Ok(items)
}

/// One frame of a source as its own Part 10 object: `header` (the source's bytes before Pixel
/// Data, `FrameIndex::header`) with only PerFrameFunctionalGroupsSequence item `frame_index`
/// (as item 0), NumberOfFrames 1 and no offset-table elements, and `span` as its Pixel Data
/// (native: the bytes, OB/OW; encapsulated: an empty Basic Offset Table, the span's items, the
/// delimiter). Same transfer syntax as the source.
///
/// A `header` that doesn't parse is reported as [`FrameDecodeError::BadSpan`] (`header: ...`):
/// the header comes from `index_frames` on the same source, so it is an internal inconsistency
/// (a stale or mismatched index), not a codec failure.
pub fn single_frame_part10(
    header: &[u8],
    frame_index: usize,
    span: &[u8],
    facts: &PixelFacts,
) -> Result<Vec<u8>, FrameDecodeError> {
    let mut object = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader(header)
        .map_err(|error| FrameDecodeError::BadSpan(format!("header: {error}")))?;

    // A slide's ICC profile lives in its optical paths; a frame on its own is colour managed
    // by the top-level one. The path comes from the frame's own per-frame item, so it is read
    // before that sequence is cut down to the one item.
    let slide_profile = super::wsi::wsi_frame_icc_profile(&object, frame_index);

    if let Some(per_frame) = object.get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE) {
        let items = per_frame.items().unwrap_or_default();
        let Some(item) = items.get(frame_index).cloned() else {
            return Err(FrameDecodeError::BadSpan(format!(
                "frame {frame_index}, but {} per-frame functional group items",
                items.len()
            )));
        };
        object.put(DataElement::new(
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            VR::SQ,
            DataSetSequence::new(vec![item], Length::UNDEFINED),
        ));
    }
    if let Some(profile) = slide_profile {
        object.put(DataElement::new(
            tags::ICC_PROFILE,
            VR::OB,
            PrimitiveValue::U8(profile.into()),
        ));
    }
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("1"),
    ));
    for tag in [
        tags::EXTENDED_OFFSET_TABLE,
        tags::EXTENDED_OFFSET_TABLE_LENGTHS,
        Tag(0x7FE0, 0x0003),
    ] {
        object.remove_element(tag);
    }

    if facts.encapsulated {
        let fragments: Vec<Vec<u8>> = span_items(span)?.into_iter().map(<[u8]>::to_vec).collect();
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::<u32>::new(), fragments),
        ));
    } else {
        // A byte-swapped span keeps OW, so its reader undoes the swap as it did in the source.
        let vr = if facts.bits_allocated > 8 || facts.byte_swapped {
            VR::OW
        } else {
            VR::OB
        };
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            vr,
            PrimitiveValue::U8(span.to_vec().into()),
        ));
    }

    let mut bytes = Vec::new();
    object
        .write_all(&mut bytes)
        .map_err(|error| FrameDecodeError::Codec(format!("writing the frame: {error}")))?;
    Ok(bytes)
}
