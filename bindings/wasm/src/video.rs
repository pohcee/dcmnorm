//! Video for a page that decodes it in pieces: `indexVideo` (every frame and segment of a file, read
//! once) and `VideoSegmentDecoder` (frames of one segment from its bytes alone, so any worker can
//! take any segment).
//!
//! Every error is a JS `Error` with a machine-readable `code`:
//!
//! | code | meaning |
//! |---|---|
//! | `DV_VIDEO_UNSUPPORTED` | not a video, or one this build cannot decode; the message names it |
//! | `DV_VIDEO_INVALID` | it should be such a video, but it cannot be decoded |
//! | `DV_VIDEO_NEEDS_EARLIER` | the segment takes `earlier` segments before it as well |
//! | `DV_VIDEO_IO` | the source's `read` failed; `cause` is what it threw |
//! | `DV_VIDEO_ARGUMENT` | a bad argument |
//!
//! A damaged frame is no error: it comes with its `damage`.

use dcmnorm::dicom_io::{
    index_video, FrameShape, ReadError, VideoSegmentDecoder, VideoSegmentsError,
};
use js_sys::{Array, Object, Uint8Array};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, SourceInput};
use crate::frames::{coded, float_array, message_of, set};

#[wasm_bindgen(typescript_custom_section)]
const VIDEO_TS_TYPES: &'static str = r#"
/** A run of frames of a video that decodes on its own. */
export interface VideoSegment {
  /** Number of its first frame, counted from 0. The segments' frames join up. */
  firstFrame: number;
  frameCount: number;
  /**
   * [offset0, length0, offset1, length1, ...]: the bytes it takes, to be joined in this order. They
   * are absolute offsets in the source, or in `VideoIndex.stream` if that is not null.
   */
  spans: Float64Array;
  /** For `new VideoSegmentDecoder`, of the same version of this module. */
  index: string;
  /**
   * Mostly the segment is enough. But a keyframe of H.264 can promise that it depends on nothing
   * before it when that is not so. Then decoding throws `DV_VIDEO_NEEDS_EARLIER`, and takes so many
   * of the segments before this one as well. 0 if that can't be.
   */
  earlier: number;
}

export interface VideoIndex {
  codec: 'MPEG-2' | 'H.264' | 'HEVC';
  /** Decoded frames have this size. */
  rows: number; columns: number;
  /** 1: grey frames, 3: RGBA frames. */
  samplesPerPixel: 1 | 3;
  /** How many frames the stream holds. This counts, whatever NumberOfFrames says. */
  frames: number;
  /** NumberOfFrames. */
  declaredFrames: number;
  /** Frames a second according to the stream; null if it doesn't say. */
  frameRate: number | null;
  segments: VideoSegment[];
  /** Frames known to be damaged before decoding. Decoding finds the other damaged ones. */
  unreadableFrames: number[];
  /** What is known to be lost around the stream (transport packets, the end of the file), or null. */
  incomplete: string | null;
  /** The bare stream of a file that wraps it in a container; null when the source holds it bare. */
  stream: Uint8Array | null;
}

/** The size and kind of the frames, as in `VideoIndex`. */
export interface VideoFrameShape { rows: number; columns: number; samplesPerPixel: number; }

export interface VideoFrame {
  /** Its number in the video, counted from 0. */
  frame: number;
  /** Why the pixels must not be trusted; null for a good frame. */
  damage: string | null;
  /** `rows * columns` bytes of grey, or four times as many of RGBA (alpha 255). */
  data: Uint8Array;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "VideoIndex")]
    pub type JsVideoIndex;

    #[wasm_bindgen(typescript_type = "VideoFrameShape")]
    pub type JsVideoFrameShape;

    #[wasm_bindgen(typescript_type = "string | string[]")]
    pub type JsSegmentIndexes;

    #[wasm_bindgen(typescript_type = "VideoFrame | undefined")]
    pub type JsVideoFrame;
}

fn video_error(error: &VideoSegmentsError) -> JsValue {
    let code = match error {
        VideoSegmentsError::Read(ReadError::UnsupportedTransferSyntax { .. })
        | VideoSegmentsError::Unsupported(_) => "DV_VIDEO_UNSUPPORTED",
        VideoSegmentsError::Read(_) | VideoSegmentsError::Invalid(_) => "DV_VIDEO_INVALID",
        VideoSegmentsError::NeedsEarlier => "DV_VIDEO_NEEDS_EARLIER",
        VideoSegmentsError::Argument(_) => "DV_VIDEO_ARGUMENT",
    };
    coded(code, &error.to_string())
}

fn text_or_null(text: Option<String>) -> JsValue {
    text.map_or(JsValue::NULL, JsValue::from)
}

/// Finds every frame and segment of a Part 10 video file. It reads the pixel data once, into this
/// module's memory, and decodes nothing. `source` is a `Uint8Array`, an `ArrayBuffer` or a
/// random-access `{ size, read(offset, length) }`.
///
/// Which transfer syntaxes it takes is in `listTransferSyntaxes()` (`canDecodePixelData`).
#[wasm_bindgen(js_name = indexVideo)]
pub fn index_video_js(source: crate::dataset::JsDatasetSource) -> Result<JsVideoIndex, JsValue> {
    let failure = Failure::default();
    let mut input = SourceInput::parse(&source.into(), &failure, "source")
        .map_err(|error| coded("DV_VIDEO_ARGUMENT", &message_of(&error)))?;
    let index = index_video(&mut *input.reader());
    if let Some(error) = failure.take_error(|message| coded("DV_VIDEO_IO", message)) {
        return Err(error);
    }
    let index = index.map_err(|error| video_error(&error))?;

    let segments = Array::new();
    for segment in &index.segments {
        let object = Object::new();
        set(&object, "firstFrame", segment.frames.start);
        set(&object, "frameCount", segment.frames.len() as u32);
        let spans = segment.spans.iter();
        let flat: Vec<f64> = spans
            .flat_map(|&(at, len)| [at as f64, len as f64])
            .collect();
        set(&object, "spans", float_array(&flat));
        set(&object, "index", segment.index.as_str());
        set(&object, "earlier", segment.earlier);
        segments.push(&object);
    }
    let unreadable: Array = index.unreadable.iter().map(|&n| JsValue::from(n)).collect();
    let stream = index.stream.as_deref();

    let object = Object::new();
    set(&object, "codec", index.codec);
    set(&object, "rows", index.rows);
    set(&object, "columns", index.columns);
    set(&object, "samplesPerPixel", index.samples_per_pixel);
    set(&object, "frames", index.frames);
    set(&object, "declaredFrames", index.declared_frames);
    let rate = index.frame_rate.map_or(JsValue::NULL, JsValue::from);
    set(&object, "frameRate", rate);
    set(&object, "segments", segments);
    set(&object, "unreadableFrames", unreadable);
    set(&object, "incomplete", text_or_null(index.incomplete));
    let stream = stream.map_or(JsValue::NULL, |bytes| Uint8Array::from(bytes).into());
    set(&object, "stream", stream);
    Ok(object.unchecked_into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShapeJs {
    rows: u16,
    columns: u16,
    samples_per_pixel: u16,
}

/// Decodes frames of one segment, one at a time and in display order. The next frame costs one
/// picture, while a new decoder starts at the segment's keyframe, so keep it for frames that will
/// be asked for soon. Call `free()` when done.
#[wasm_bindgen(js_name = VideoSegmentDecoder)]
pub struct JsVideoSegmentDecoder(VideoSegmentDecoder);

#[wasm_bindgen(js_class = VideoSegmentDecoder)]
impl JsVideoSegmentDecoder {
    /// `bytes` are the segment's `spans`, read and joined; `index` is its `index`. It gives out
    /// `frameCount` frames from `firstFrame` on, which is a number in the video and not in the
    /// segment.
    ///
    /// After `DV_VIDEO_NEEDS_EARLIER`, `bytes` and `index` (an array then) are those of the `earlier`
    /// segments before it and of the segment itself, in order.
    #[wasm_bindgen(constructor)]
    pub fn new(
        bytes: Vec<u8>,
        index: JsSegmentIndexes,
        shape: JsVideoFrameShape,
        #[wasm_bindgen(js_name = firstFrame)] first_frame: u32,
        #[wasm_bindgen(js_name = frameCount)] frame_count: u32,
    ) -> Result<JsVideoSegmentDecoder, JsValue> {
        let shape: ShapeJs = serde_wasm_bindgen::from_value(shape.into())
            .map_err(|error| coded("DV_VIDEO_ARGUMENT", &format!("frame shape: {error}")))?;
        let shape = FrameShape {
            rows: shape.rows,
            columns: shape.columns,
            samples_per_pixel: shape.samples_per_pixel,
        };
        let wanted = first_frame..first_frame.saturating_add(frame_count);
        let index: JsValue = index.into();
        let indexes: Option<Vec<String>> = match index.dyn_ref::<Array>() {
            Some(several) => several.iter().map(|one| one.as_string()).collect(),
            None => index.as_string().map(|one| vec![one]),
        };
        let indexes = indexes.ok_or_else(|| {
            coded(
                "DV_VIDEO_ARGUMENT",
                "index: a string or an array of strings",
            )
        })?;
        VideoSegmentDecoder::new(bytes, &indexes, shape, wanted)
            .map(JsVideoSegmentDecoder)
            .map_err(|error| video_error(&error))
    }

    /// The next frame, or `undefined` after the last.
    pub fn next(&mut self) -> Result<JsVideoFrame, JsValue> {
        let frame = self.0.next_frame().map_err(|error| video_error(&error))?;
        let Some(frame) = frame else {
            return Ok(JsValue::UNDEFINED.unchecked_into());
        };
        let object = Object::new();
        set(&object, "frame", frame.number);
        set(&object, "damage", text_or_null(frame.damage));
        set(&object, "data", Uint8Array::from(frame.pixels.as_slice()));
        Ok(object.unchecked_into())
    }
}
