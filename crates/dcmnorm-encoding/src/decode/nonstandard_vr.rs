//! (dcmnorm) Explicit VR elements whose two VR bytes are no VR of DICOM, such as the "xs" and "lt" that some writers
//! take from their own dictionaries ("US or SS", "US, SS or OW"). The VR says whether a 2-byte or a 4-byte length
//! follows, so what an unknown one means has to be told from the bytes: a wrong guess loses the rest of the data set.

use super::{ReadLengthSnafu, ReadReservedSnafu, Result};
use byteordered::byteorder::ByteOrder;
use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry};
use dcmnorm_core::header::{DataElementHeader, Length};
use dcmnorm_core::{Tag, VR};
use dcmnorm_dictionary::StandardDataDictionary;
use snafu::ResultExt;
use std::io::Read;
use std::str::FromStr;

/// The length field of an explicit VR element (PS3.5 7.1.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LengthForm {
    /// 2 bytes, directly after the VR: a header of 8 bytes.
    Short,
    /// 4 bytes, after 2 reserved bytes: a header of 12 bytes.
    Long,
}

/// Whether the two bytes are a VR of DICOM.
pub(crate) fn is_standard(vr: [u8; 2]) -> bool {
    std::str::from_utf8(&vr).is_ok_and(|vr| VR::from_str(vr).is_ok())
}

fn standard_length_form(vr: VR) -> LengthForm {
    match vr {
        VR::OB
        | VR::OD
        | VR::OF
        | VR::OL
        | VR::OV
        | VR::OW
        | VR::SQ
        | VR::SV
        | VR::UC
        | VR::UN
        | VR::UR
        | VR::UT
        | VR::UV => LengthForm::Long,
        _ => LengthForm::Short,
    }
}

/// No element with an unknown VR is taken to be this long, if its length could be something else.
const IMPLAUSIBLE_LENGTH: u32 = 1 << 20;

/// The length field of the element `tag` whose VR bytes are `vr`. `after` is what follows them, as far as it is there
/// (6 bytes are enough).
///
/// An unknown VR has a long one, as PS3.5 7.1.2 asks for VRs to come, if its reserved bytes are zero. If they are not,
/// they are a short length. Zero may also be the short length of an empty element: then the next 4 bytes are the tag of
/// another element, which comes after `tag` and would be a length out of all proportion.
pub fn length_form(tag: Tag, vr: [u8; 2], after: &[u8], little_endian: bool) -> LengthForm {
    if is_standard(vr) {
        return VR::from_binary(vr).map_or(LengthForm::Long, standard_length_form);
    }
    // "OB or OW": long either way, and Pixel Data may well be that large.
    if vr.eq_ignore_ascii_case(b"ox") {
        return LengthForm::Long;
    }
    match *after {
        [a, b, ..] if [a, b] != [0, 0] => LengthForm::Short,
        [_, _, a, b, c, d, ..] => {
            let (length, next) = if little_endian {
                let next = Tag(u16::from_le_bytes([a, b]), u16::from_le_bytes([c, d]));
                (u32::from_le_bytes([a, b, c, d]), next)
            } else {
                let next = Tag(u16::from_be_bytes([a, b]), u16::from_be_bytes([c, d]));
                (u32::from_be_bytes([a, b, c, d]), next)
            };
            if length != u32::MAX && length >= IMPLAUSIBLE_LENGTH && next > tag {
                LengthForm::Short
            } else {
                LengthForm::Long
            }
        }
        // Nothing follows an empty element at the end.
        [_, _] => LengthForm::Short,
        _ => LengthForm::Long,
    }
}

/// The VR to go by for the element `tag` with the unknown VR `vr` and a value of `length` bytes: that of the dictionary if
/// the value can have it, else what `vr` is known to stand for, else UN.
pub(crate) fn resolve<D: DataDictionary>(dict: &D, tag: Tag, vr: [u8; 2], length: u32) -> VR {
    let fits = |vr: &VR| match vr {
        // The items of a sequence that was not declared as one are not looked for.
        VR::SQ => false,
        VR::US | VR::SS | VR::OW => length % 2 == 0,
        VR::UL | VR::SL | VR::FL | VR::AT | VR::OL | VR::OF => length % 4 == 0,
        VR::FD | VR::OD | VR::SV | VR::UV | VR::OV => length % 8 == 0,
        _ => true,
    };
    if length == u32::MAX {
        return VR::UN;
    }
    dict.by_tag(tag)
        .map(|entry| entry.vr().relaxed())
        .filter(|vr| *vr != VR::UN)
        .or_else(|| VR::from_binary(vr))
        .filter(fits)
        .unwrap_or(VR::UN)
}

pub(crate) fn warn(tag: Tag, written: [u8; 2], resolved: VR) {
    tracing::warn!(
        "{} has the VR \"{}\", which DICOM doesn't have; it is read as {}",
        tag,
        written.escape_ascii(),
        resolved
    );
}

/// The rest of the header of the element `tag` whose VR bytes, `written`, are no VR of DICOM, for the decoders that can't
/// look ahead: an empty element with a short length is not told from a long one.
pub(crate) fn decode_nonstandard_header<S, E>(
    source: &mut S,
    tag: Tag,
    written: [u8; 2],
) -> Result<(DataElementHeader, usize)>
where
    S: ?Sized + Read,
    E: ByteOrder,
{
    let mut first = [0u8; 2];
    source.read_exact(&mut first).context(ReadReservedSnafu)?;
    let (length, bytes_read) = if first != [0, 0] {
        (u32::from(E::read_u16(&first)), 8)
    } else {
        let mut length = [0u8; 4];
        source.read_exact(&mut length).context(ReadLengthSnafu)?;
        (E::read_u32(&length), 12)
    };
    let vr = resolve(&StandardDataDictionary, tag, written, length);
    warn(tag, written, vr);
    Ok((DataElementHeader::new(tag, vr, Length(length)), bytes_read))
}
