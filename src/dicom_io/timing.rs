//! The attributes that say how fast the frames of a cine follow each other. Everything that wants a
//! frame rate reads them here.

use dcmnorm_core::{PrimitiveValue, Tag};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;

/// The text of an attribute whose VR is one of text, without its padding.
///
/// It may be held as UN: a long one has to be where the VR is explicit, because the length of text
/// has 16 bits there (PS3.5 6.2.2; PS3.3 C.7.6.5 says so of FrameTimeVector), and some systems
/// write UN for what they do not know. Those bytes are the same text.
pub(super) fn element_text(object: &DefaultDicomObject, tag: Tag) -> Option<String> {
    let element = object.get(tag)?;
    let text = match element.value().primitive() {
        Some(PrimitiveValue::U8(bytes)) => String::from_utf8_lossy(bytes).into_owned(),
        _ => element.to_str().ok()?.into_owned(),
    };
    Some(text.trim_matches(is_padding).to_owned())
}

fn is_padding(c: char) -> bool {
    c.is_whitespace() || c == '\0'
}

/// The values of an IS or DS attribute as they are written, each without padding. None if it is
/// absent or empty.
pub(super) fn values(object: &DefaultDicomObject, tag: Tag) -> Vec<String> {
    element_text(object, tag)
        .filter(|text| !text.is_empty())
        .map_or(Vec::new(), |text| {
            text.split('\\')
                .map(|value| value.trim_matches(is_padding).to_owned())
                .collect()
        })
}

/// Those of them that can be a rate or a duration: numbers above 0. The first increment of a
/// FrameTimeVector is always 0 and says nothing about the rate.
pub(super) fn positive_values(object: &DefaultDicomObject, tag: Tag) -> Vec<(String, f64)> {
    values(object, tag)
        .into_iter()
        .filter_map(|text| {
            let number: f64 = text.parse().ok()?;
            (number.is_finite() && number > 0.0).then_some((text, number))
        })
        .collect()
}

/// The positive values of FrameTimeVector, in milliseconds.
///
/// For the dcmnorm command and the WebAssembly binding only, and may change at any time.
#[doc(hidden)]
pub fn frame_time_vector(object: &DefaultDicomObject) -> Vec<f64> {
    positive_values(object, tags::FRAME_TIME_VECTOR)
        .into_iter()
        .map(|(_, number)| number)
        .collect()
}

type Rate = (f64, &'static str);

fn first(object: &DefaultDicomObject, tag: Tag, name: &'static str) -> Option<Rate> {
    Some((positive_values(object, tag).first()?.1, name))
}

/// The frame rate that the file records, in frames a second, and the attribute it is from: CineRate,
/// else FrameTime, else the mean of FrameTimeVector (both in milliseconds a frame).
fn recorded(object: &DefaultDicomObject) -> Option<Rate> {
    first(object, tags::CINE_RATE, "CineRate")
        .or_else(|| {
            let (ms, name) = first(object, tags::FRAME_TIME, "FrameTime")?;
            Some((1000.0 / ms, name))
        })
        .or_else(|| {
            let times = frame_time_vector(object);
            let mean = times.iter().sum::<f64>() / times.len() as f64;
            (!times.is_empty()).then(|| (1000.0 / mean, "FrameTimeVector"))
        })
        .filter(|(rate, _)| rate.is_finite() && *rate > 0.0)
}

#[cfg(any(feature = "video-codec", test))]
pub(super) fn recorded_frame_rate(object: &DefaultDicomObject) -> Option<f64> {
    recorded(object).map(|(rate, _)| rate)
}

/// The rate to show the frames at: what the file recommends, else what it records. With the name of
/// the attribute it is from.
///
/// For the dcmnorm command and the WebAssembly binding only, and may change at any time.
#[doc(hidden)]
pub fn display_frame_rate(object: &DefaultDicomObject) -> Option<(f64, &'static str)> {
    first(
        object,
        tags::RECOMMENDED_DISPLAY_FRAME_RATE_IN_FLOAT,
        "RecommendedDisplayFrameRateInFloat",
    )
    .or_else(|| {
        first(
            object,
            tags::RECOMMENDED_DISPLAY_FRAME_RATE,
            "RecommendedDisplayFrameRate",
        )
    })
    .or_else(|| recorded(object))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcmnorm_core::{DataElement, VR};
    use dcmnorm_object::{FileMetaTableBuilder, InMemDicomObject};

    fn object(elements: &[(Tag, VR, PrimitiveValue)]) -> DefaultDicomObject {
        let elements = elements
            .iter()
            .map(|(tag, vr, value)| DataElement::new(*tag, *vr, value.clone()));
        let meta = FileMetaTableBuilder::new()
            .transfer_syntax("1.2.840.10008.1.2.1")
            .media_storage_sop_class_uid("1.2")
            .media_storage_sop_instance_uid("1.2.3");
        InMemDicomObject::from_element_iter(elements)
            .with_meta(meta)
            .unwrap()
    }

    /// The same value as text and as the bytes of UN, with the padding of each.
    fn both(tag: Tag, vr: VR, text: &str) -> [(Tag, VR, PrimitiveValue); 2] {
        let bytes = |pad: &str| PrimitiveValue::from(format!("{text}{pad}").into_bytes());
        [
            (tag, vr, PrimitiveValue::from(text)),
            (tag, VR::UN, bytes(" ")),
        ]
    }

    #[test]
    fn every_timing_attribute_reads_the_same_as_un() {
        for (tag, vr, text, expected, name) in [
            (tags::CINE_RATE, VR::IS, "25", 25.0, "CineRate"),
            (tags::FRAME_TIME, VR::DS, " 40.0 ", 25.0, "FrameTime"),
            (
                tags::FRAME_TIME_VECTOR,
                VR::DS,
                "0\\ 40\\40.0 \\40",
                25.0,
                "FrameTimeVector",
            ),
            (
                tags::RECOMMENDED_DISPLAY_FRAME_RATE,
                VR::IS,
                "15",
                15.0,
                "RecommendedDisplayFrameRate",
            ),
        ] {
            for element in both(tag, vr, text) {
                let held = object(std::slice::from_ref(&element));
                let shown = display_frame_rate(&held);
                assert_eq!(shown, Some((expected, name)), "{element:?}");
                if tag != tags::RECOMMENDED_DISPLAY_FRAME_RATE {
                    assert_eq!(recorded_frame_rate(&held), Some(expected), "{element:?}");
                }
            }
        }
        // Padding with NULL, as other systems pad.
        let padded = PrimitiveValue::from(b"0\\40\0".to_vec());
        let held = object(&[(tags::FRAME_TIME_VECTOR, VR::UN, padded)]);
        assert_eq!(values(&held, tags::FRAME_TIME_VECTOR), ["0", "40"]);
    }

    /// An attribute that says nothing usable leaves the word to the next one.
    #[test]
    fn unusable_values_are_passed_over() {
        let held = object(&[
            (
                tags::RECOMMENDED_DISPLAY_FRAME_RATE_IN_FLOAT,
                VR::FL,
                PrimitiveValue::from(0.0f32),
            ),
            (tags::CINE_RATE, VR::IS, PrimitiveValue::from("0")),
            (tags::FRAME_TIME, VR::DS, PrimitiveValue::from("junk")),
            (
                tags::FRAME_TIME_VECTOR,
                VR::DS,
                PrimitiveValue::from("0\\20\\\\-3\\inf\\20"),
            ),
        ]);
        assert_eq!(display_frame_rate(&held), Some((50.0, "FrameTimeVector")));
        assert_eq!(frame_time_vector(&held), [20.0, 20.0]);
        assert_eq!(values(&held, tags::FRAME_TIME_VECTOR).len(), 6);
        assert_eq!(values(&held, tags::ROWS), Vec::<String>::new());
        for nothing in ["", " ", "0", "0\\0"] {
            let vector = PrimitiveValue::from(nothing);
            let held = object(&[(tags::FRAME_TIME_VECTOR, VR::DS, vector)]);
            assert_eq!(display_frame_rate(&held), None, "{nothing:?}");
        }
        let float = PrimitiveValue::from(29.97f32);
        let held = object(&[(tags::RECOMMENDED_DISPLAY_FRAME_RATE_IN_FLOAT, VR::FL, float)]);
        assert_eq!(display_frame_rate(&held).unwrap().0, 29.97);
    }
}
