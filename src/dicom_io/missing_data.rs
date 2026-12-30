//! What a conversion writes into a file whose JPEG 2000 frames lacked image data. In the new file they look whole, so
//! the file itself has to say it (PS3.3 C.7.6.1.1.5).

use dcmnorm_core::header::HasLength as _;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_jpeg2000::codestream::{defect, Defect};
use dcmnorm_object::DefaultDicomObject;

use super::io::{is_htj2k_transfer_syntax, is_jpeg2000_transfer_syntax, number_of_frames};
use super::mpeg::add_lossy_step;
use super::render::{jpeg2000_frame_bytes, FrameWarning};
use super::timing::{element_text, values};

/// The characters that ST and LT hold (PS3.5 6.2).
const DESCRIPTION_LENGTH: usize = 1024;
const COMMENTS_LENGTH: usize = 10240;

/// The JPEG 2000 frames of a source that lack image data.
pub(super) struct MissingImageData {
    /// The syntax of the source, if it is one whose frames are checked.
    jpeg2000: bool,
    high_throughput: bool,
    /// From 0, in order.
    frames: Vec<usize>,
    /// The stored bytes of all frames checked.
    stored: u64,
}

impl MissingImageData {
    pub(super) fn new(source_uid: &str) -> Self {
        Self {
            jpeg2000: is_jpeg2000_transfer_syntax(source_uid),
            high_throughput: is_htj2k_transfer_syntax(source_uid),
            frames: Vec::new(),
            stored: 0,
        }
    }

    /// For frames that are checked elsewhere (see [`Self::add`]), of a source with `stored` bytes of them.
    pub(super) fn known(source_uid: &str, stored: u64) -> Self {
        Self {
            stored,
            ..Self::new(source_uid)
        }
    }

    pub(super) fn add(&mut self, frame: usize) {
        self.frames.push(frame);
        self.frames.sort_unstable();
    }

    /// Of every frame of `object`.
    pub(super) fn of(object: &DefaultDicomObject) -> Self {
        let mut missing = Self::new(object.meta().transfer_syntax());
        // Every frame has a fragment, whatever NumberOfFrames says.
        let fragments = object
            .get(tags::PIXEL_DATA)
            .and_then(|element| element.fragments())
            .map_or(0, |fragments| fragments.len());
        for frame in 0..fragments.min(number_of_frames(object)) {
            if let Some(bytes) = jpeg2000_frame_bytes(object, frame) {
                missing.check(frame, &bytes);
            }
        }
        missing
    }

    /// Looks at the stored bytes of the next frame. Decodes no samples.
    pub(super) fn check(&mut self, frame: usize, codestream: &[u8]) {
        if !self.jpeg2000 {
            return;
        }
        self.stored += codestream.len() as u64;
        if defect(codestream) == Some(Defect::ImageDataMissing) {
            self.frames.push(frame);
        }
    }

    pub(super) fn any(&self) -> bool {
        !self.frames.is_empty()
    }

    /// Says in `object`, which describes the decoded frames, that some lacked image data. Nothing if none did.
    pub(super) fn mark(&self, object: &mut DefaultDicomObject) {
        if !self.any() {
            return;
        }
        let already = values(object, tags::LOSSY_IMAGE_COMPRESSION);
        if already.first().map(String::as_str) != Some("01") {
            let method = if self.high_throughput {
                "ISO_15444_15"
            } else {
                "ISO_15444_1"
            };
            let ratio = native_length(object) as f64 / self.stored.max(1) as f64;
            add_lossy_step(object, method, format!("{ratio:.2}"));
        }
        write_note(object, &self.frames);
    }
}

/// Says in `object` that image data was missing in the frames that `warnings` lists as `"image_data_missing"`, as every
/// conversion does: see [`transcode_dcmnorm_object`](crate::dicom_io::transcode_dcmnorm_object). For a caller that writes
/// attributes after converting, which may replace the note, or that decodes the frames itself. `warnings` are the
/// [`frame_warnings`](crate::dicom_io::frame_warnings) of the source; those of other kinds are passed over.
///
/// A note that is there already isn't written again, and text that is there stays. LossyImageCompression becomes `01`. Its
/// ratio and method are left as they are, since only a conversion can measure them.
pub fn mark_missing_image_data(object: &mut DefaultDicomObject, warnings: &[FrameWarning]) {
    let total = number_of_frames(object);
    let missing = Defect::ImageDataMissing.as_str();
    let mut frames: Vec<usize> = warnings
        .iter()
        .filter(|found| found.warning == missing && found.frame_index < total)
        .map(|found| found.frame_index)
        .collect();
    frames.sort_unstable();
    frames.dedup();
    if frames.is_empty() {
        return;
    }
    object.put(DataElement::new(
        tags::LOSSY_IMAGE_COMPRESSION,
        VR::CS,
        PrimitiveValue::from("01"),
    ));
    write_note(object, &frames);
}

/// The sentence about `missing`, unless it is there: where it fits, with the list of the frames if that fits.
fn write_note(object: &mut DefaultDicomObject, missing: &[usize]) {
    let total = number_of_frames(object);
    let texts = [true, false].map(|list| describe(missing, total, list));
    let places = [
        (tags::DERIVATION_DESCRIPTION, VR::ST, DESCRIPTION_LENGTH),
        (tags::IMAGE_COMMENTS, VR::LT, COMMENTS_LENGTH),
    ];
    let says = |tag| {
        let there = element_text(object, tag).unwrap_or_default();
        texts.iter().any(|text| there.contains(text))
    };
    if places.iter().any(|&(tag, ..)| says(tag)) {
        return;
    }
    for (tag, vr, most) in places {
        if texts.iter().any(|text| append(object, tag, vr, most, text)) {
            return;
        }
    }
    // Both are full: LossyImageCompression alone has to tell.
}

/// The bytes of all frames, uncompressed.
fn native_length(object: &DefaultDicomObject) -> u64 {
    let number = |tag: Tag| {
        let element = object.get(tag)?;
        element.uint16().ok().map(u64::from)
    };
    let samples = number(tags::SAMPLES_PER_PIXEL).unwrap_or(1);
    let bytes = number(tags::BITS_ALLOCATED).unwrap_or(8).div_ceil(8);
    [number(tags::ROWS), number(tags::COLUMNS)]
        .into_iter()
        .map(|size| size.unwrap_or(0))
        .chain([samples, bytes, number_of_frames(object) as u64])
        .fold(1, u64::saturating_mul)
}

/// The sentence for `missing` (from 0) of `total` frames: which they are, or only how many.
fn describe(missing: &[usize], total: usize, list: bool) -> String {
    let one = "of its JPEG 2000 data when this file was converted. It has less detail than the original or blank parts.";
    let many = "of their JPEG 2000 data when this file was converted. They have less detail than the original or blank parts.";
    let start = "Image data missing:";
    match missing {
        _ if total <= 1 => format!("{start} the image lacked part {one}"),
        [frame] => format!("{start} frame {} of {total} lacked part {one}", frame + 1),
        _ if list => format!(
            "{start} frames {} of {total} lacked part {many}",
            ranges(missing)
        ),
        _ => format!(
            "{start} {} of {total} frames lacked part {many}",
            missing.len()
        ),
    }
}

/// `frames` (from 0) counted from 1: "2, 5 to 7".
fn ranges(frames: &[usize]) -> String {
    frames
        .chunk_by(|a, b| a + 1 == *b)
        .map(|run| match run {
            [one] => (one + 1).to_string(),
            _ => format!("{} to {}", run[0] + 1, run[run.len() - 1] + 1),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Writes `text` after what the attribute says already. `false` if that is more than it can hold, or can't be read.
fn append(object: &mut DefaultDicomObject, tag: Tag, vr: VR, most: usize, text: &str) -> bool {
    let before = match object.get(tag) {
        None => String::new(),
        // Bytes of an unknown character set.
        Some(element) if !element.is_empty() && element.vr() == VR::UN => return false,
        Some(_) => match element_text(object, tag) {
            Some(before) => before,
            None => return false,
        },
    };
    let all = if before.is_empty() {
        text.to_owned()
    } else {
        format!("{before}\r\n{text}")
    };
    if all.chars().count() > most {
        return false;
    }
    object.put(DataElement::new(tag, vr, PrimitiveValue::from(all)));
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sentence_names_the_frames() {
        assert_eq!(ranges(&[1, 4, 5, 6]), "2, 5 to 7");
        assert_eq!(
            describe(&[1, 4, 5, 6], 120, true),
            "Image data missing: frames 2, 5 to 7 of 120 lacked part of their JPEG 2000 data when this file was converted. \
             They have less detail than the original or blank parts."
        );
        assert_eq!(
            describe(&[0], 1, true),
            "Image data missing: the image lacked part of its JPEG 2000 data when this file was converted. It has less \
             detail than the original or blank parts."
        );
        assert!(describe(&[3], 9, false).starts_with("Image data missing: frame 4 of 9 lacked"));
        assert!(describe(&[3, 8], 9, false).starts_with("Image data missing: 2 of 9 frames lacked"));
    }
}
