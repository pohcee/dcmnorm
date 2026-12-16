//! Movies: `DicomInstance.renderMovie` for the frames of a file, and `MovieWriter` for frames that
//! the page draws itself.

use dcmnorm::dicom_io::{movie_writer, render_dicom_movie, MovieFormat, RenderPipelineOptions};
use js_sys::{Object, Reflect, Uint8Array};
use serde::Deserialize;
use wasm_bindgen::prelude::*;
use wasm_bindgen::Clamped;

use crate::{
    bounding_boxes, parse_optional, to_js_err, BoundingBoxInput, DicomInstance, RegionInput,
};

#[wasm_bindgen(typescript_custom_section)]
const MOVIE_TS_TYPES: &'static str = r#"
export interface RenderMovieOptions {
  /** Output size in pixels, as in RenderFrameOptions. */
  outputWidth?: number;
  outputHeight?: number;
  windowCenter?: number;
  windowWidth?: number;
  /** Frames per second, default 24. */
  fps?: number;
  /** Render only this rectangle of every frame (source pixels), before scaling. */
  region?: RegionOption;
  /** Filled boxes over every frame, as in RenderFrameOptions. */
  boundingBoxes?: BoundingBoxOption[];
  boundingBoxColor?: [number, number, number];
}

export interface RenderedMovie {
  /** 'video/mp4' or 'video/quicktime'. */
  mimeType: string;
  data: Uint8Array;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "RenderMovieOptions | undefined")]
    pub type JsRenderMovieOptions;

    #[wasm_bindgen(typescript_type = "RenderedMovie")]
    pub type JsRenderedMovie;

    #[wasm_bindgen(typescript_type = "'mp4' | 'mov' | undefined")]
    pub type JsMovieFormat;
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderMovieOptionsInput {
    output_width: Option<u32>,
    output_height: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    fps: Option<f64>,
    region: Option<RegionInput>,
    bounding_boxes: Option<Vec<BoundingBoxInput>>,
    bounding_box_color: Option<[u8; 3]>,
}

fn rendered_movie(format: MovieFormat, file: &[u8]) -> Result<JsRenderedMovie, JsError> {
    let result = Object::new();
    let data = Uint8Array::from(file);
    for (key, value) in [
        ("mimeType", JsValue::from_str(format.mime_type())),
        ("data", data.into()),
    ] {
        Reflect::set(&result, &JsValue::from_str(key), &value)
            .map_err(|_| JsError::new(&format!("failed to set {key}")))?;
    }
    Ok(JsValue::from(result).unchecked_into())
}

#[wasm_bindgen]
impl DicomInstance {
    /// Renders every frame to an H.264 MP4 movie. This takes a while for long or large images, so
    /// call it in a worker.
    #[wasm_bindgen(js_name = renderMovie)]
    pub fn render_movie(
        &self,
        options: Option<JsRenderMovieOptions>,
    ) -> Result<JsRenderedMovie, JsError> {
        let options: RenderMovieOptionsInput = parse_optional(options.map(JsValue::from))?;
        let pipeline_options = RenderPipelineOptions {
            window_center: options.window_center,
            window_width: options.window_width,
            output_width: options.output_width,
            output_height: options.output_height,
            region: options.region.map(Into::into),
            bounding_boxes: bounding_boxes(options.bounding_boxes.unwrap_or_default())?,
            bounding_box_color: options.bounding_box_color.unwrap_or_default(),
            ..Default::default()
        };
        let fps = options.fps.unwrap_or(24.0);
        let format = MovieFormat::Mp4;
        let file = render_dicom_movie(&self.object, format, &pipeline_options, fps);
        rendered_movie(format, &file.map_err(to_js_err)?)
    }
}

/// Makes an H.264 movie of frames that the page draws: one `addRgba` or `addRgb` for each, then
/// `finish`. Each frame is encoded at once, and only the encoded video is kept. An odd width or
/// height gets one more column or row, because H.264 wants even ones. Call `free` to give up a movie
/// before its end.
#[wasm_bindgen]
pub struct MovieWriter {
    /// None once the movie is finished.
    writer: Option<dcmnorm::dicom_io::MovieWriter>,
    format: MovieFormat,
    pixels: usize,
}

#[wasm_bindgen]
impl MovieWriter {
    /// `fps` is 0.001 to 1000; 29.97 means 30000/1001 and so on. `format` is 'mp4' by default.
    #[wasm_bindgen(constructor)]
    pub fn new(
        width: u32,
        height: u32,
        fps: f64,
        format: Option<JsMovieFormat>,
    ) -> Result<MovieWriter, JsError> {
        let format = match format.map(JsValue::from).filter(|f| !f.is_null()) {
            None => MovieFormat::Mp4,
            Some(format) => match format.as_string().as_deref() {
                Some("mp4") => MovieFormat::Mp4,
                Some("mov") => MovieFormat::Mov,
                _ => return Err(JsError::new("invalid format; expected 'mp4' or 'mov'")),
            },
        };
        Ok(MovieWriter {
            writer: Some(movie_writer(width, height, fps, format).map_err(to_js_err)?),
            format,
            pixels: width as usize * height as usize,
        })
    }

    /// Adds a frame of `width * height * 3` bytes.
    #[wasm_bindgen(js_name = addRgb)]
    pub fn add_rgb(&mut self, rgb: &[u8]) -> Result<(), JsError> {
        self.writer()?.add_rgb(rgb).map_err(to_js_err)
    }

    /// Adds a frame of `width * height * 4` bytes, such as the `data` of a canvas's ImageData.
    /// Alpha is ignored.
    #[wasm_bindgen(js_name = addRgba)]
    pub fn add_rgba(&mut self, rgba: Clamped<Vec<u8>>) -> Result<(), JsError> {
        self.writer()?;
        let Clamped(mut data) = rgba;
        if data.len() != 4 * self.pixels {
            return Err(JsError::new(&format!(
                "a frame has {} bytes of RGBA, not {}",
                4 * self.pixels,
                data.len()
            )));
        }
        for n in 0..self.pixels {
            data.copy_within(4 * n..4 * n + 3, 3 * n);
        }
        data.truncate(3 * self.pixels);
        self.writer()?.add_rgb(&data).map_err(to_js_err)
    }

    /// Ends the movie. The writer takes no more frames.
    pub fn finish(&mut self) -> Result<JsRenderedMovie, JsError> {
        let writer = self.writer.take().ok_or_else(already_finished)?;
        rendered_movie(self.format, &writer.finish().map_err(to_js_err)?)
    }

    fn writer(&mut self) -> Result<&mut dcmnorm::dicom_io::MovieWriter, JsError> {
        self.writer.as_mut().ok_or_else(already_finished)
    }
}

fn already_finished() -> JsError {
    JsError::new("the movie is already finished; make a new MovieWriter for another")
}
