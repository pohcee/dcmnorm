//! Samples of JPEG, JPEG Lossless and JPEG-LS images that are deeper than BitsStored says.
//!
//! What is coded is the image, as PS3.5 8.2.4 has it for JPEG 2000: cut off at BitsStored, 4096 would be read as 0. But
//! these codestreams don't say whether their samples are signed, and many files have a precision of 16 over fewer bits
//! without using them: encoders take BitsAllocated for it. So the header is believed as long as the samples fit, and the
//! precision of the codestream taken only for a frame in which one doesn't. Where the header says that an overlay lies
//! in the bits above, they are no part of the value.

use std::borrow::Cow;

use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;

use super::io::{
    encapsulated_frame_fragment_range, normalize_transfer_syntax_uid, number_of_frames,
    set_bits_stored,
};
use super::render::has_embedded_overlay;

/// JPEG Baseline/Extended/Lossless/JPEG-LS, whose codestreams have the marker segments of JPEG (JPEG 2000 doesn't).
// Retired processes too: old files use them.
#[allow(deprecated)]
pub(super) fn is_jpeg_or_jpegls_transfer_syntax(uid: &str) -> bool {
    matches!(
        normalize_transfer_syntax_uid(uid),
        uids::JPEG_BASELINE8_BIT
            | uids::JPEG_EXTENDED12_BIT
            | uids::JPEG_EXTENDED35
            | uids::JPEG_SPECTRAL_SELECTION_NON_HIERARCHICAL68
            | uids::JPEG_SPECTRAL_SELECTION_NON_HIERARCHICAL79
            | uids::JPEG_FULL_PROGRESSION_NON_HIERARCHICAL1012
            | uids::JPEG_FULL_PROGRESSION_NON_HIERARCHICAL1113
            | uids::JPEG_LOSSLESS
            | uids::JPEG_LOSSLESS_NON_HIERARCHICAL15
            | uids::JPEG_EXTENDED_HIERARCHICAL1618
            | uids::JPEG_EXTENDED_HIERARCHICAL1719
            | uids::JPEG_SPECTRAL_SELECTION_HIERARCHICAL2022
            | uids::JPEG_SPECTRAL_SELECTION_HIERARCHICAL2123
            | uids::JPEG_FULL_PROGRESSION_HIERARCHICAL2426
            | uids::JPEG_FULL_PROGRESSION_HIERARCHICAL2527
            | uids::JPEG_LOSSLESS_HIERARCHICAL28
            | uids::JPEG_LOSSLESS_HIERARCHICAL29
            | uids::JPEG_LOSSLESS_SV1
            | uids::JPEGLS_LOSSLESS
            | uids::JPEGLS_NEAR_LOSSLESS
    )
}

/// The bits of a sample as the frame header (SOF) of a JPEG or JPEG-LS codestream has them.
pub(super) fn precision(codestream: &[u8]) -> Option<u16> {
    let mut rest = codestream.strip_prefix(&[0xFF, 0xD8])?;
    loop {
        rest = rest.strip_prefix(&[0xFF])?;
        let (&marker, after) = rest.split_first()?;
        match marker {
            0xFF => continue, // a fill byte: the next one begins the marker
            // TEM and RSTn have no length.
            0x01 | 0xD0..=0xD7 => {
                rest = after;
                continue;
            }
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF | 0xF7 => {
                return after.get(2).copied().map(u16::from);
            }
            0xD8..=0xDA => return None, // the scan, without a frame header
            _ => {}
        }
        let length = u16::from_be_bytes([*after.first()?, *after.get(1)?]);
        rest = after.get(usize::from(length)..)?;
    }
}

/// What the header says of the samples.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Declared {
    pub(super) bits_allocated: u16,
    pub(super) bits_stored: u16,
    pub(super) signed: bool,
}

impl Declared {
    /// `None` when samples can't be deeper, or what is above BitsStored is an overlay.
    pub(super) fn of(object: &DefaultDicomObject) -> Option<Self> {
        let number = |tag| object.get(tag).and_then(|element| element.uint16().ok());
        let bits_allocated = number(tags::BITS_ALLOCATED)?;
        let declared = Self {
            bits_allocated,
            bits_stored: number(tags::BITS_STORED).unwrap_or(bits_allocated),
            signed: number(tags::PIXEL_REPRESENTATION) == Some(1),
        };
        (declared.has_room() && !has_embedded_overlay(object)).then_some(declared)
    }

    pub(super) fn has_room(self) -> bool {
        matches!(self.bits_allocated, 8 | 16)
            && self.bits_stored > 0
            && self.bits_stored < self.bits_allocated
    }

    /// The bits of a sample of one decoded frame (little-endian): BitsStored if every sample fits, else `precision`.
    pub(super) fn depth(self, decoded: &[u8], precision: Option<u16>) -> u16 {
        let Some(precision) =
            precision.filter(|bits| (self.bits_stored + 1..=self.bits_allocated).contains(bits))
        else {
            return self.bits_stored;
        };
        let bits = u32::from(self.bits_stored);
        let limit = 1i32 << (bits - 1);
        let shift = 32 - u32::from(precision);
        // Nothing above BitsStored, or a negative value that is extended to the precision.
        let fits = |sample: u32| {
            sample >> bits == 0
                || (self.signed && (-limit..0).contains(&(((sample << shift) as i32) >> shift)))
        };
        let all_fit = if self.bits_allocated == 8 {
            decoded.iter().all(|&byte| fits(u32::from(byte)))
        } else {
            let words = decoded.as_chunks::<2>().0;
            words
                .iter()
                .all(|&word| fits(u32::from(u16::from_le_bytes(word))))
        };
        if all_fit {
            self.bits_stored
        } else {
            precision
        }
    }

    /// Writes the values of signed samples of `depth` bits in all of BitsAllocated, so that they are the same when read
    /// with more bits.
    pub(super) fn extend(self, decoded: &mut [u8], depth: u16) {
        if !self.signed || depth >= self.bits_allocated {
            return;
        }
        let shift = self.bits_allocated - depth;
        if self.bits_allocated == 8 {
            for byte in decoded {
                *byte = (((*byte << shift) as i8) >> shift) as u8;
            }
        } else {
            for word in decoded.as_chunks_mut::<2>().0 {
                let sample = u16::from_le_bytes(*word);
                *word = (((sample << shift) as i16) >> shift).to_le_bytes();
            }
        }
    }
}

/// [`precision`] of frame `frame_index`. `None` for other transfer syntaxes, and if the frame's fragments can't be told
/// from those of other frames.
pub(super) fn frame_precision(object: &DefaultDicomObject, frame_index: usize) -> Option<u16> {
    if !is_jpeg_or_jpegls_transfer_syntax(object.meta().transfer_syntax()) {
        return None;
    }
    precision(&frame_codestream(object, frame_index)?)
}

/// The stored bytes of frame `frame_index`.
pub(super) fn frame_codestream(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<Cow<'_, [u8]>> {
    let range = encapsulated_frame_fragment_range(object, frame_index)?;
    match object.get(tags::PIXEL_DATA)?.fragments()?.get(range)? {
        [one] => Some(Cow::Borrowed(one)),
        many => Some(Cow::Owned(many.concat())),
    }
}

/// The bits of a sample of frame `frame_index`, given its decoded samples, if BitsStored is too few.
pub(super) fn frame_depth(
    object: &DefaultDicomObject,
    frame_index: usize,
    decoded: &[u8],
) -> Option<u16> {
    let declared = Declared::of(object)?;
    let depth = declared.depth(decoded, frame_precision(object, frame_index));
    (depth > declared.bits_stored).then_some(depth)
}

/// Gives the compressed `object` the BitsStored and HighBit that its decoded frames need, and makes the samples of all
/// frames fit them. Changes nothing if the header is right.
pub(super) fn settle_decoded_frames(object: &mut DefaultDicomObject, decoded: &mut [u8]) {
    let Some(declared) = Declared::of(object) else {
        return;
    };
    let frames = number_of_frames(object);
    let length = decoded.len() / frames;
    if length == 0 || !decoded.len().is_multiple_of(frames) {
        return;
    }
    let depths: Vec<u16> = decoded
        .chunks_exact(length)
        .enumerate()
        .map(|(frame, samples)| declared.depth(samples, frame_precision(object, frame)))
        .collect();
    let depth = depths.iter().copied().max().unwrap_or(0);
    if depth <= declared.bits_stored {
        return;
    }
    for (samples, &depth) in decoded.chunks_exact_mut(length).zip(&depths) {
        declared.extend(samples, depth);
    }
    set_bits_stored(object, depth);
}
