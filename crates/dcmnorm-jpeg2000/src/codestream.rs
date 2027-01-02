//! Structural reads of a JPEG 2000 fragment's main header, without decoding.
//!
//! A DICOM JPEG 2000 fragment is normally a raw codestream (ITU-T T.800 Annex A: `FF4F` SOC,
//! then the `FF51` SIZ marker segment), but some encoders store a whole JP2 file (T.800
//! Annex I: a signature box, `ftyp`, a `jp2h` header box - whose `colr` box can carry an ICC
//! profile - then the `jp2c` box holding the codestream). [`locate`] finds the codestream in
//! either form by walking the structure, never by searching for marker bytes: a byte search for
//! `FF51` can match inside an ICC profile (16-bit tone curves contain `FF xx` pairs) and read
//! nonsense as the component count or precision.

use std::borrow::Cow;

use j2k::{DecodeSettings, J2kDecoder, J2kView};

use crate::stuffing::or_corrected;

/// The JP2 signature box: length 12, type `jP  `, content `0D0A870A`.
pub const JP2_SIGNATURE: [u8; 12] = [
    0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20, 0x0D, 0x0A, 0x87, 0x0A,
];
const SOC: [u8; 2] = [0xFF, 0x4F];
const EOC: [u8; 2] = [0xFF, 0xD9];
const SIZ: [u8; 2] = [0xFF, 0x51];
const COD: u8 = 0x52;
const SOT: u8 = 0x90;
const SOD: u8 = 0x93;

/// How the codestream is stored in the fragment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Container {
    /// A raw codestream (`FF4F FF51 ...`).
    Codestream,
    /// A JP2 file; the codestream is the payload of its `jp2c` box.
    Jp2,
}

/// The codestream inside a fragment, and how it was stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Located<'a> {
    pub container: Container,
    /// Starts with SOC. For a fragment that is only the first part of a frame, this is the
    /// part of the codestream that fragment holds.
    pub codestream: &'a [u8],
}

/// Finds the codestream in a fragment: the fragment itself when it starts with SOC, the `jp2c`
/// box's payload when it is a JP2 file. `None` when it is neither, or the JP2 boxes are cut off
/// before `jp2c` or its payload does not start with SOC.
pub fn locate(fragment: &[u8]) -> Option<Located<'_>> {
    if fragment.starts_with(&SOC) {
        return Some(Located {
            container: Container::Codestream,
            codestream: fragment,
        });
    }
    if !fragment.starts_with(&JP2_SIGNATURE) {
        return None;
    }
    let mut pos = 0usize;
    while pos + 8 <= fragment.len() {
        let lbox = u32::from_be_bytes(fragment[pos..pos + 4].try_into().ok()?) as u64;
        let kind = &fragment[pos + 4..pos + 8];
        let (header, length) = match lbox {
            // the box runs to the end of the file
            0 => (8u64, (fragment.len() - pos) as u64),
            // the 64-bit XLBox follows the type
            1 => {
                let xl = fragment.get(pos + 8..pos + 16)?;
                (16, u64::from_be_bytes(xl.try_into().ok()?))
            }
            2..=7 => return None,
            n => (8, n),
        };
        if length < header {
            return None;
        }
        let payload_start = pos + header as usize;
        if kind == b"jp2c" {
            // a fragment may hold only the start of the box
            let end = (pos as u64)
                .saturating_add(length)
                .min(fragment.len() as u64) as usize;
            let codestream = fragment.get(payload_start..end)?;
            return codestream.starts_with(&SOC).then_some(Located {
                container: Container::Jp2,
                codestream,
            });
        }
        pos = usize::try_from((pos as u64).checked_add(length)?).ok()?;
    }
    None
}

/// The image and component parameters of a codestream's SIZ marker segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Siz {
    pub width: u32,
    pub height: u32,
    /// One entry per component (Csiz of them): its bit depth (Ssiz low 7 bits + 1) ...
    pub precisions: Vec<u8>,
    /// ... and whether its samples are signed (Ssiz bit 7).
    pub signed: Vec<bool>,
}

impl Siz {
    pub fn components(&self) -> u16 {
        self.precisions.len() as u16
    }

    /// The widest component's bit depth.
    pub fn max_precision(&self) -> u8 {
        self.precisions.iter().copied().max().unwrap_or(0)
    }

    /// Whether the red, green and blue of each pixel are packed into one 24-bit sample, in a codestream of an image that
    /// the header says is RGB with three samples of 8 bits. Some writers make such files. PS3.5 8.2.4 doesn't allow it,
    /// and nothing in the file tells which end of the sample is red: see [`unpack_rgb`].
    pub fn packs_rgb(
        &self,
        samples_per_pixel: u16,
        bits_allocated: u16,
        photometric: Option<&str>,
    ) -> bool {
        samples_per_pixel == 3
            && bits_allocated == 8
            && photometric.is_some_and(|photometric| photometric.trim() == "RGB")
            && self.precisions == [24]
            && self.signed == [false]
    }
}

/// Reads the SIZ marker segment, which T.800 A.5.1 places right after SOC. Layout: FF51, Lsiz
/// (2), Rsiz (2), Xsiz, Ysiz, XOsiz, YOsiz, XTsiz, YTsiz, XTOsiz, YTOsiz (4 each), Csiz (2), then
/// Ssiz/XRsiz/YRsiz (1 each) per component; Lsiz = 38 + 3 * Csiz.
pub fn read_siz(codestream: &[u8]) -> Option<Siz> {
    if !codestream.starts_with(&SOC) || codestream.get(2..4)? != SIZ {
        return None;
    }
    let segment = &codestream[4..];
    let lsiz = usize::from(u16::from_be_bytes(segment.get(0..2)?.try_into().ok()?));
    let u32_at = |offset: usize| -> Option<u32> {
        Some(u32::from_be_bytes(
            segment.get(offset..offset + 4)?.try_into().ok()?,
        ))
    };
    let (xsiz, ysiz, xosiz, yosiz) = (u32_at(4)?, u32_at(8)?, u32_at(12)?, u32_at(16)?);
    let csiz = usize::from(u16::from_be_bytes(segment.get(36..38)?.try_into().ok()?));
    if csiz == 0 || lsiz != 38 + 3 * csiz || xsiz <= xosiz || ysiz <= yosiz {
        return None;
    }
    let components = segment.get(38..38 + 3 * csiz)?;
    let ssiz = components
        .as_chunks::<3>()
        .0
        .iter()
        .map(|component| component[0]);
    Some(Siz {
        width: xsiz - xosiz,
        height: ysiz - yosiz,
        precisions: ssiz.clone().map(|s| (s & 0x7F) + 1).collect(),
        signed: ssiz.map(|s| s & 0x80 != 0).collect(),
    })
}

/// The red, green and blue of a 24-bit sample (see [`Siz::packs_rgb`]), with red in the high byte (0xRRGGBB), as packed
/// colors are usually written. Red and blue are the other way round if the writer took the bytes R, G, B for a
/// little-endian number. So the colors are certain only where red and blue are equal.
pub fn unpack_rgb(sample: i32) -> [u8; 3] {
    let [_, red, green, blue] = sample.to_be_bytes();
    [red, green, blue]
}

/// The Multiple Component Transformation flag of the main header's COD marker segment (T.800
/// A.6.1: FF52, Lcod (2), Scod (1), progression order (1), layers (2), MCT (1)). Walks the main
/// header's marker segments from SIZ to the first tile-part (SOT); `None` when there is no COD
/// there or the header is malformed.
pub fn uses_mct(codestream: &[u8]) -> Option<bool> {
    if !codestream.starts_with(&SOC) {
        return None;
    }
    let mut pos = 2usize;
    loop {
        let marker = codestream.get(pos..pos + 2)?;
        if marker[0] != 0xFF || marker[1] == SOT || marker[1] == SOD {
            return None;
        }
        let length = usize::from(u16::from_be_bytes(
            codestream.get(pos + 2..pos + 4)?.try_into().ok()?,
        ));
        if length < 2 {
            return None;
        }
        if marker[1] == COD {
            return codestream.get(pos + 8).map(|&mct| mct != 0);
        }
        pos += 2 + length;
    }
}

/// The most bytes that may stand where the end marker should be: zeros or `FF`s written over it, and padding.
const MAX_BYTES_FOR_EOC: usize = 4;

/// The tile-parts of a raw codestream that are there from their first byte to their last.
struct TileParts {
    /// The end of the last of them.
    end: usize,
    /// How many there are.
    count: usize,
    /// Every tile says how many tile-parts it has (`TNsot`), and has them.
    complete: bool,
    /// After them comes the start of another one, whose length (`Psot`) runs past the end of the data, or whose
    /// header does.
    cut: bool,
}

/// Follows the tile-part headers (T.800 A.4.2) from one to the next: each says how long its tile-part is (`Psot`).
/// `None` if one of them can't be right, or has an open end (`Psot` 0).
fn whole_tile_parts(codestream: &[u8]) -> Option<TileParts> {
    let u16_at = |at: usize| {
        Some(u16::from_be_bytes(
            codestream.get(at..at + 2)?.try_into().ok()?,
        ))
    };
    let u32_at = |at: usize| {
        Some(u32::from_be_bytes(
            codestream.get(at..at + 4)?.try_into().ok()?,
        ))
    };

    // SIZ after SOC (see `read_siz`): the image and tile grid.
    read_siz(codestream)?;
    let tiles_along = |size: usize, tile: usize, origin: usize| -> Option<u32> {
        let extent = u32_at(size)?.checked_sub(u32_at(origin)?)?;
        let length = u32_at(tile)?;
        (length > 0).then(|| extent.div_ceil(length))
    };
    let tile_count = tiles_along(8, 24, 32)?.checked_mul(tiles_along(12, 28, 36)?)?;
    // Isot has 16 bits, and 65535 isn't one of its values.
    if tile_count == 0 || tile_count > 65535 {
        return None;
    }

    // The main header's marker segments, up to the first tile-part.
    let mut pos = 2usize;
    while codestream.get(pos..pos + 2)? != [0xFF, SOT] {
        let length = usize::from(u16_at(pos + 2)?);
        if codestream[pos] != 0xFF || length < 2 {
            return None;
        }
        pos += 2 + length;
    }

    // Of each tile: the tile-parts there are, and how many there should be once one of them says so.
    let mut parts = vec![(0u16, None::<u8>); tile_count as usize];
    let (mut count, mut cut) = (0, false);
    while codestream.get(pos..pos + 2) == Some(&[0xFF, SOT]) {
        // Lsot (2), Isot (2), Psot (4), TPsot (1), TNsot (1)
        if codestream.len() < pos + 12 {
            cut = true;
            break;
        }
        let length = u32_at(pos + 6)? as usize;
        let (index, total) = (codestream[pos + 10], codestream[pos + 11]);
        let (seen, expected) = parts.get_mut(usize::from(u16_at(pos + 4)?))?;
        // SOT (12 bytes) and SOD (2) are in every tile-part. A Psot of 0 is "up to EOC".
        if u16_at(pos + 2)? != 10 || length < 14 || u16::from(index) != *seen {
            return None;
        }
        if total != 0 {
            if expected.is_some_and(|expected| expected != total) {
                return None;
            }
            *expected = Some(total);
        }
        if length > codestream.len() - pos {
            // Another tile-part after its start: the length is wrong, not the end missing.
            if has_tile_part_inside(&codestream[pos + 12..]) {
                return None;
            }
            cut = true;
            break;
        }
        *seen += 1;
        count += 1;
        pos += length;
    }
    let complete = parts
        .iter()
        .all(|&(seen, expected)| expected.is_some_and(|expected| u16::from(expected) == seen));
    Some(TileParts {
        end: pos,
        count,
        complete,
        cut,
    })
}

/// Whether another tile-part starts in `rest`, which begins after the SOT marker segment of one. Its packet data can't
/// hold that marker (an FF there is followed by at most 8F), but the marker segments before the data can.
fn has_tile_part_inside(rest: &[u8]) -> bool {
    let mut pos = 0usize;
    while let Some(&[0xFF, marker, high, low]) = rest.get(pos..pos + 4) {
        if marker == SOD {
            break;
        }
        pos += 2 + usize::from(u16::from_be_bytes([high, low]));
    }
    rest.get(pos..).is_some_and(|data| {
        data.windows(4)
            .any(|bytes| bytes == [0xFF, SOT, 0x00, 0x0A])
    })
}

/// Whether `rest`, what follows the last tile-part, is no more than what may stand in the end marker's place.
fn is_filling(rest: &[u8]) -> bool {
    rest.len() <= MAX_BYTES_FOR_EOC && rest.iter().all(|&b| b == 0x00 || b == 0xFF)
}

/// Where the end marker (EOC, `FFD9`) of a raw codestream belongs, if it isn't there and is provably all that is
/// missing; `None` for a codestream that has it, and for one that lacks anything else.
///
/// Some encoders write zeros over the marker. The image is complete then, and this proves it from the tile-part headers
/// (T.800 A.4.2) alone: each says how long its tile-part is (`Psot`), which is followed from one to the next up to the
/// end of the last, inside the data; each tile of the image has all the tile-parts that it says it has (`TNsot`), in
/// order; and after the last there is nothing but up to [`MAX_BYTES_FOR_EOC`] bytes `00` or `FF`. A codestream that
/// doesn't say one of these isn't given the benefit of the doubt.
pub fn missing_end_marker(codestream: &[u8]) -> Option<usize> {
    let parts = whole_tile_parts(codestream)?;
    (parts.complete && !parts.cut && is_filling(&codestream[parts.end..])).then_some(parts.end)
}

/// What can be shown of a raw codestream that is cut off: its whole tile-parts, with an end marker after them. `None`
/// for a codestream that isn't cut off, one that lacks only its end marker (see [`missing_end_marker`]), and one that
/// is cut off inside its first tile-part, of which nothing can be shown.
///
/// Cut off is a codestream that ends inside a tile-part, or right after one although it doesn't say that this was the
/// last. One that has its end marker isn't: a tile-part that seems to run past it is damage, which is for the decoder to
/// refuse.
///
/// [`decode`](crate::htj2k::decode) refuses a codestream that is cut off. Give it this one to show the image, together
/// with the warning that [`defect`] tells. Don't store what it decodes as if it were the image.
pub fn whole_part_of_cut_off(codestream: &[u8]) -> Option<Vec<u8>> {
    let filling = codestream
        .iter()
        .rev()
        .take(MAX_BYTES_FOR_EOC)
        .take_while(|&&b| b == 0x00 || b == 0xFF)
        .count();
    if (0..=filling).any(|n| codestream[..codestream.len() - n].ends_with(&EOC)) {
        return None;
    }
    let parts = whole_tile_parts(codestream)?;
    let ends_early = parts.cut || (!parts.complete && is_filling(&codestream[parts.end..]));
    (parts.count > 0 && ends_early).then(|| [&codestream[..parts.end], &EOC].concat())
}

/// `codestream` with the end marker that it lacks, if [`missing_end_marker`] says that nothing else is missing.
pub(crate) fn with_end_marker(codestream: &[u8]) -> Cow<'_, [u8]> {
    match missing_end_marker(codestream) {
        Some(end) => {
            tracing::warn!("the JPEG 2000 codestream has no end marker (EOC); nothing else is missing, so it is decoded as if it had one");
            Cow::Owned([&codestream[..end], &EOC].concat())
        }
        None => Cow::Borrowed(codestream),
    }
}

/// What is wrong with a codestream that is decoded nevertheless, the worst last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Defect {
    /// It lacks its end marker (EOC) and nothing else, so its samples are right: the tile-part headers prove it (see
    /// [`missing_end_marker`]), or every packet is there.
    EndMarkerMissing,
    /// Its samples are deeper than BitsStored says, and some need more than that. [`defect`] doesn't give this: it takes
    /// the header and the samples to tell.
    BitDepthUncertain,
    /// The red, green and blue of its pixels are packed into one sample, and which end is red can't be told: red and
    /// blue may be swapped. [`defect`] doesn't give this either.
    ColorOrderUncertain,
    /// Whether part of the image is missing can't be told: its headers can't be read. A decoder refuses most of these.
    CompletenessUnknown,
    /// Part of the image isn't there: see [`lacks_image_data`] and [`whole_part_of_cut_off`]. Its samples are not those
    /// of the image that was encoded.
    ImageDataMissing,
}

impl Defect {
    /// `"end_marker_missing"`, `"bit_depth_uncertain"`, `"color_order_uncertain"`, `"completeness_unknown"` or
    /// `"image_data_missing"`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EndMarkerMissing => "end_marker_missing",
            Self::BitDepthUncertain => "bit_depth_uncertain",
            Self::ColorOrderUncertain => "color_order_uncertain",
            Self::CompletenessUnknown => "completeness_unknown",
            Self::ImageDataMissing => "image_data_missing",
        }
    }
}

/// The [`Defect`] of a raw codestream, or of the one in a JP2 file. `None` only for a codestream that was read and has
/// everything. Decodes no samples.
pub fn defect(fragment: &[u8]) -> Option<Defect> {
    if missing_end_marker(fragment).is_some() {
        return Some(Defect::EndMarkerMissing);
    }
    let cut_off = whole_part_of_cut_off(fragment);
    let checked = match &cut_off {
        Some(left) => packets_missing(left),
        None => locate(fragment).and_then(|located| packets_missing(located.codestream)),
    };
    match checked {
        None => Some(Defect::CompletenessUnknown),
        Some(true) => Some(Defect::ImageDataMissing),
        // Without a count of the tile-parts it may turn out that every packet of a codestream without end is there.
        Some(false) => cut_off.map(|_| Defect::EndMarkerMissing),
    }
}

/// Whether a raw codestream that has its end marker lacks some of its packets: a decoder takes what is there for the
/// whole image then, and shows it at a lower quality or with parts of it blank.
///
/// This reads the packet headers. The tile-part headers alone don't tell: a tile-part needn't say how many its tile
/// has (`TNsot` 0). `false` for a codestream that can't be read, which is for the decoder to refuse.
pub fn lacks_image_data(codestream: &[u8]) -> bool {
    packets_missing(codestream).unwrap_or(false)
}

/// [`lacks_image_data`], or `None` for a codestream that can't be read or has no end marker.
fn packets_missing(codestream: &[u8]) -> Option<bool> {
    // FFD9 can't be inside packet data, whose FFs are followed by at most 8F.
    let end = codestream.windows(2).rposition(|marker| marker == EOC)?;
    // With the end marker `j2k` takes missing packets for empty ones.
    let settings = DecodeSettings::strict().with_partial_codestream(true);
    let read = |codestream: &[u8]| {
        J2kView::parse_with_settings(&codestream[..end], settings)
            .and_then(J2kDecoder::from_view)
            .and_then(|mut decoder| decoder.codestream_completeness())
    };
    or_corrected(Cow::Borrowed(codestream), read)
        .ok()
        .map(|completeness| !completeness.is_complete())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SOC + SIZ (64x32, the given Ssiz per component) + COD (MCT as given) + SOT.
    fn codestream(ssiz: &[u8], mct: bool) -> Vec<u8> {
        let mut out = vec![0xFF, 0x4F, 0xFF, 0x51];
        out.extend_from_slice(&((38 + 3 * ssiz.len()) as u16).to_be_bytes());
        out.extend_from_slice(&[0, 0]); // Rsiz
        for value in [64u32, 32, 0, 0, 64, 32, 0, 0] {
            out.extend_from_slice(&value.to_be_bytes());
        }
        out.extend_from_slice(&(ssiz.len() as u16).to_be_bytes());
        for &s in ssiz {
            out.extend_from_slice(&[s, 1, 1]);
        }
        out.extend_from_slice(&[
            0xFF,
            0x52,
            0x00,
            0x0C,
            0x00,
            0x00,
            0x00,
            0x01,
            u8::from(mct),
            5,
            4,
            4,
            0,
            1,
        ]);
        out.extend_from_slice(&[0xFF, 0x90, 0x00, 0x0A, 0, 0, 0, 0, 0, 0, 0, 1]);
        out
    }

    fn jp2_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    /// A JP2 file around `codestream` whose colr box carries `icc` as its ICC profile.
    fn jp2(codestream: &[u8], icc: &[u8]) -> Vec<u8> {
        let mut out = JP2_SIGNATURE.to_vec();
        out.extend(jp2_box(b"ftyp", b"jp2 \0\0\0\0jp2 "));
        let mut header = jp2_box(b"ihdr", &[0, 0, 0, 32, 0, 0, 0, 64, 0, 3, 7, 7, 0, 0]);
        let mut colr = vec![2, 0, 0];
        colr.extend_from_slice(icc);
        header.extend(jp2_box(b"colr", &colr));
        out.extend(jp2_box(b"jp2h", &header));
        out.extend(jp2_box(b"jp2c", codestream));
        out
    }

    /// Bytes that look like the start of a SIZ segment to a byte search: FF51, and 40 bytes
    /// on 0x97, which a naive reader takes for a 24-bit Ssiz.
    fn decoy() -> Vec<u8> {
        let mut icc = vec![0x11u8; 64];
        icc.extend_from_slice(&[0xFF, 0x51]);
        icc.extend(std::iter::repeat_n(0x22, 38));
        icc.push(0x97);
        icc.extend(std::iter::repeat_n(0x33, 64));
        // and a decoy COD with MCT 0
        icc.extend_from_slice(&[0xFF, 0x52, 0, 12, 0, 0, 0, 1, 0]);
        icc
    }

    #[test]
    fn reads_a_raw_codestream() {
        let cs = codestream(&[7, 7, 7], true);
        let located = locate(&cs).unwrap();
        assert_eq!(located.container, Container::Codestream);
        let siz = read_siz(located.codestream).unwrap();
        assert_eq!(
            (siz.width, siz.height, siz.components(), siz.max_precision()),
            (64, 32, 3, 8)
        );
        assert_eq!(siz.signed, vec![false; 3]);
        assert_eq!(uses_mct(located.codestream), Some(true));
    }

    #[test]
    fn finds_the_codestream_of_a_jp2_past_an_icc_profile_with_marker_like_bytes() {
        let cs = codestream(&[7, 7, 7], true);
        let file = jp2(&cs, &decoy());
        let located = locate(&file).unwrap();
        assert_eq!(located.container, Container::Jp2);
        assert_eq!(located.codestream, &cs[..]);
        let siz = read_siz(located.codestream).unwrap();
        assert_eq!((siz.components(), siz.max_precision()), (3, 8));
        assert_eq!(uses_mct(located.codestream), Some(true));
    }

    #[test]
    fn per_component_precision_and_sign() {
        let siz = read_siz(&codestream(&[0x8B, 7, 15], false)).unwrap();
        assert_eq!(siz.precisions, vec![12, 8, 16]);
        assert_eq!(siz.signed, vec![true, false, false]);
        assert_eq!(siz.max_precision(), 16);
        assert_eq!(uses_mct(&codestream(&[7], false)), Some(false));
    }

    #[test]
    fn handles_xlbox_and_to_end_boxes() {
        let cs = codestream(&[7], false);
        let mut file = JP2_SIGNATURE.to_vec();
        // ftyp with a 64-bit length
        file.extend_from_slice(&1u32.to_be_bytes());
        file.extend_from_slice(b"ftyp");
        file.extend_from_slice(&(16u64 + 12).to_be_bytes());
        file.extend_from_slice(b"jp2 \0\0\0\0jp2 ");
        // jp2c running to the end of the file
        file.extend_from_slice(&0u32.to_be_bytes());
        file.extend_from_slice(b"jp2c");
        file.extend_from_slice(&cs);
        assert_eq!(locate(&file).unwrap().codestream, &cs[..]);
    }

    /// The offsets of the tile-parts of `codestream`, and the end of the last.
    fn tile_parts(codestream: &[u8]) -> (Vec<usize>, usize) {
        let (mut pos, mut found) = (2, Vec::new());
        while codestream[pos + 1] != SOT {
            pos += 2 + usize::from(u16::from_be_bytes([
                codestream[pos + 2],
                codestream[pos + 3],
            ]));
        }
        while codestream.get(pos..pos + 2) == Some(&[0xFF, SOT]) {
            found.push(pos);
            pos += u32::from_be_bytes(codestream[pos + 6..pos + 10].try_into().unwrap()) as usize;
        }
        (found, pos)
    }

    #[test]
    fn a_missing_end_marker_is_found_only_where_nothing_else_is_missing() {
        let whole = include_bytes!("testdata/lrcp-12-tile-parts.j2k");
        let (parts, end) = tile_parts(whole);
        assert_eq!((parts.len(), end), (12, whole.len() - 2));
        assert_eq!(missing_end_marker(whole), None, "it has one");
        assert_eq!(missing_end_marker(&[&whole[..], &[0xFF]].concat()), None);
        for tail in [&[][..], &[0, 0], &[0, 0, 0xFF]] {
            let stream = [&whole[..end], tail].concat();
            assert_eq!(missing_end_marker(&stream), Some(end), "{tail:02X?}");
        }

        let changed = |change: &dyn Fn(&mut Vec<u8>)| {
            let mut stream = whole[..end].to_vec();
            change(&mut stream);
            missing_end_marker(&stream)
        };
        // Tile-parts are gone: the decoder would show what is left of the image without a word.
        assert_eq!(changed(&|s| s.truncate(parts[11])), None);
        assert_eq!(changed(&|s| s.truncate(parts[11] + 5)), None);
        assert_eq!(changed(&|s| drop(s.drain(parts[3]..parts[4]))), None);
        // No tile-part says how many there should be, or they disagree.
        assert_eq!(
            changed(&|s| parts.iter().for_each(|part| s[part + 11] = 0)),
            None
        );
        assert_eq!(changed(&|s| s[parts[5] + 11] = 11), None);
        // One that does is enough.
        assert_eq!(changed(&|s| s[parts[5] + 11] = 0), Some(end));
        // So is the last one alone, as long as it is there.
        let only_last = |s: &mut Vec<u8>| parts[..11].iter().for_each(|part| s[part + 11] = 0);
        assert_eq!(changed(&only_last), Some(end));
        assert_eq!(
            changed(&|s| {
                only_last(s);
                s.truncate(parts[11]);
            }),
            None
        );
        // The last has an open end (Psot 0), or one past the data.
        assert_eq!(changed(&|s| s[parts[11] + 6..][..4].fill(0)), None);
        assert_eq!(changed(&|s| s[parts[11] + 9] ^= 0x01), None);
        // A tile without any tile-part: the image is twice as wide.
        assert_eq!(
            changed(&|s| s[8..12].copy_from_slice(&128u32.to_be_bytes())),
            None
        );
        // Every cut short of the end.
        for cut in 0..end {
            assert_eq!(missing_end_marker(&whole[..cut]), None, "cut at {cut}");
        }
    }

    #[test]
    fn what_can_be_shown_of_a_codestream_that_is_cut_off() {
        let whole = include_bytes!("testdata/lrcp-12-tile-parts.j2k");
        let (parts, end) = tile_parts(whole);
        for cut in 0..end {
            // the tile-parts that end before the cut
            let kept = parts[1..].iter().rposition(|&start| start <= cut);
            let expected = kept.map(|i| [&whole[..parts[i + 1]], &EOC].concat());
            assert_eq!(whole_part_of_cut_off(&whole[..cut]), expected, "at {cut}");
        }
        // It isn't cut off, or only the marker is gone.
        for tail in [&[][..], &EOC, &[0xFF, 0xD9, 0], &[0, 0], &[0xFF]] {
            let stream = [&whole[..end], tail].concat();
            assert_eq!(whole_part_of_cut_off(&stream), None, "{tail:02X?}");
        }
        // Padded to an even length after the cut.
        let padded = [&whole[..parts[4]], &[0]].concat();
        assert_eq!(
            whole_part_of_cut_off(&padded),
            Some([&whole[..parts[4]], &EOC].concat())
        );

        // Damage: a length that runs past an end marker, one that ends elsewhere, bytes that are no tile-part, and a
        // tile-part that isn't the next one.
        let damaged = |change: &dyn Fn(&mut Vec<u8>)| {
            let mut stream = whole.to_vec();
            change(&mut stream);
            whole_part_of_cut_off(&stream)
        };
        assert_eq!(damaged(&|s| s[parts[5] + 6] = 0x7F), None);
        assert_eq!(damaged(&|s| s[parts[5] + 9] ^= 0x01), None);
        // The same in one that is cut off as well.
        assert_eq!(
            damaged(&|s| {
                s.truncate(parts[8] + 20);
                s[parts[5] + 6] = 0x7F;
            }),
            None
        );
        assert_eq!(
            damaged(&|s| {
                s.truncate(parts[8] + 20);
                s[parts[5]] = 0;
            }),
            None
        );
        assert_eq!(
            damaged(&|s| {
                s.truncate(parts[8] + 20);
                s.drain(parts[3]..parts[4]);
            }),
            None
        );
    }

    #[test]
    fn rejects_what_is_not_a_codestream() {
        assert_eq!(locate(&[0, 1, 2, 3]), None);
        // a JP2 cut off before its jp2c box
        let file = jp2(&codestream(&[7], false), &decoy());
        assert_eq!(locate(&file[..100]), None);
        // a jp2c box that does not hold a codestream
        let mut bad = JP2_SIGNATURE.to_vec();
        bad.extend(jp2_box(b"jp2c", &[0xFF, 0x51, 0, 0]));
        assert_eq!(locate(&bad), None);
        // SIZ must follow SOC: marker-like bytes later are not read
        let mut cs = vec![0xFF, 0x4F, 0xFF, 0x52, 0, 4, 0, 0];
        cs.extend(decoy());
        assert_eq!(read_siz(&cs), None);
        // an Lsiz that disagrees with Csiz
        let mut cs = codestream(&[7, 7, 7], false);
        cs[5] = 41;
        assert_eq!(read_siz(&cs), None);
    }
}
