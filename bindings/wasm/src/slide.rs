//! Vendor whole slide files (Aperio SVS, tiled TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana
//! BIF) in a worker: `slideOpen` reads through a synchronous `readAt(offset, length)` callback
//! (a `FileReaderSync`, an OPFS sync access handle, bytes in memory), so nothing of the file is
//! loaded but the directories and the tiles asked for. `convertSlide` streams DICOM VL Whole
//! Slide Microscopy instances into a `{ begin, write, end }` sink, one tile at a time.

use std::io;

use dcmnorm::slide::{
    convert::attributes_from_json, convert_slide, detect_slide_format, open_slide,
    slide_layout_json, RawTileEncoding, Slide, SlideConvertOptions, SlideInstanceInfo, SlideSink,
    SlideSource,
};
use js_sys::{Function, Object, Reflect, Uint8Array};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TS_SLIDE: &'static str = r#"
/** What a vendor slide file says about the scan (`SlideHandle.layout().vendor`). */
export interface SlideVendorInfo {
  /** "aperio-svs" | "tiff" | "ome-tiff" | "philips-tiff" | "leica-scn" | "ventana-bif" | "hamamatsu-ndpi" */
  format: string;
  vendor?: string;
  scanner?: string;
  scannerSerial?: string;
  software?: string;
  /** Micrometres per pixel at the base level. */
  mppX?: number;
  mppY?: number;
  objectivePower?: number;
  /** DICOM DT (YYYYMMDDHHMMSS). */
  acquisitionDateTime?: string;
  /** The file's own name/value metadata. */
  properties: Record<string, string>;
}

/**
 * A slide file's layout: describeWsiLayout's shape plus `vendor`. A level's `inputIndex` is its
 * index in `levels` (what readTile takes); an extra's is its index in `extras` (what readExtra
 * takes). Extras may also be "THUMBNAIL". Levels are TILED_FULL unless the file leaves tiles
 * out, then TILED_SPARSE listing the tiles it has.
 */
export interface SlideLayout extends WsiSlideLayout {
  vendor: SlideVendorInfo;
}

/** One tile's stored bytes: a complete JPEG, a JPEG 2000 codestream, or raw little-endian interleaved samples. */
export interface SlideTile {
  data: Uint8Array;
  /** DICOM transfer syntax of `data` ("1.2.840.10008.1.2.1" for raw samples). */
  transferSyntax: string;
}

/** A label / overview / thumbnail as one frame. */
export interface SlideExtraImage extends SlideTile {
  columns: number;
  rows: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  bitsAllocated: number;
}

/** Synchronous positional read: exactly `length` bytes from `offset`. */
export type SlideReadAt = (offset: number, length: number) => Uint8Array;

/** Which instance convertSlide is about to write. */
export interface SlideInstanceInfo {
  sopInstanceUid: string;
  /** "VOLUME" | "LABEL" | "OVERVIEW" | "THUMBNAIL" */
  kind: string;
  levelIndex?: number;
  extraIndex?: number;
  transferSyntaxUid: string;
  numberOfFrames: number;
}

/** Receives each instance's bytes (a DICOM Part 10 file) in order. */
export interface SlideSink {
  begin(info: SlideInstanceInfo): void;
  write(chunk: Uint8Array): void;
  /**
   * Optional: overwrite `bytes` at `offset` (from the instance's first byte) of what was already written, before `end`.
   * A sink that has it gets each multi-frame level's Extended Offset Table at no extra cost; without it, only levels of
   * 1024 frames or more (or 4 GiB or more) get one, and their tiles are read twice.
   */
  patch?(offset: number, bytes: Uint8Array): void;
  end(): void;
}

export interface ConvertSlideOptions {
  /** How uncompressed / LZW / deflate tiles are written: "native" (default), "jpeg2000" or "htj2k" (lossless). */
  rawEncoding?: "native" | "jpeg2000" | "htj2k";
  /** Write the label, overview and thumbnail too (default true). */
  includeExtras?: boolean;
}

export interface ConvertedSlideInstance extends SlideInstanceInfo {
  bytesWritten: number;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SlideLayout")]
    pub type JsSlideLayout;
    #[wasm_bindgen(typescript_type = "SlideTile")]
    pub type JsSlideTile;
    #[wasm_bindgen(typescript_type = "SlideExtraImage")]
    pub type JsSlideExtraImage;
    #[wasm_bindgen(typescript_type = "SlideReadAt")]
    pub type JsSlideReadAt;
    #[wasm_bindgen(typescript_type = "SlideSink")]
    pub type JsSlideSink;
    #[wasm_bindgen(typescript_type = "ConvertSlideOptions | undefined")]
    pub type JsConvertSlideOptions;
    #[wasm_bindgen(typescript_type = "ConvertedSlideInstance[]")]
    pub type JsConvertedSlideInstances;
}

/// `readAt` as a [`SlideSource`].
struct JsReadAt {
    read: Function,
    size: u64,
}

impl SlideSource for JsReadAt {
    fn size(&self) -> u64 {
        self.size
    }

    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        if offset
            .checked_add(length as u64)
            .is_none_or(|end| end > self.size)
        {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!(
                    "read of {length} bytes at {offset} is past the end ({} bytes)",
                    self.size
                ),
            ));
        }
        let value = self
            .read
            .call2(
                &JsValue::NULL,
                &JsValue::from_f64(offset as f64),
                &JsValue::from_f64(length as f64),
            )
            .map_err(|error| {
                io::Error::other(format!(
                    "readAt({offset}, {length}) threw: {}",
                    describe(&error)
                ))
            })?;
        let bytes = if value.is_instance_of::<Uint8Array>() {
            Uint8Array::from(value)
        } else if value.is_instance_of::<js_sys::ArrayBuffer>() {
            Uint8Array::new(&value)
        } else {
            return Err(io::Error::other(format!(
                "readAt({offset}, {length}) did not return a Uint8Array"
            )));
        };
        if bytes.length() as usize != length {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!(
                    "readAt({offset}, {length}) returned {} bytes",
                    bytes.length()
                ),
            ));
        }
        Ok(bytes.to_vec())
    }
}

fn describe(value: &JsValue) -> String {
    value
        .as_string()
        .or_else(|| {
            Reflect::get(value, &JsValue::from_str("message"))
                .ok()
                .and_then(|m| m.as_string())
        })
        .unwrap_or_else(|| format!("{value:?}"))
}

fn source(read_at: JsSlideReadAt, size: f64) -> Result<JsReadAt, JsError> {
    let read: Function = JsValue::from(read_at)
        .dyn_into()
        .map_err(|_| JsError::new("readAt must be a function (offset, length) => Uint8Array"))?;
    if !(size.is_finite() && size >= 0.0 && size.fract() == 0.0 && size <= 9.007_199_254_740_991e15)
    {
        return Err(JsError::new(&format!(
            "size must be a whole number of bytes, not {size}"
        )));
    }
    Ok(JsReadAt {
        read,
        size: size as u64,
    })
}

fn open(read_at: JsSlideReadAt, size: f64, name: &str) -> Result<Slide, JsError> {
    let source = source(read_at, size)?;
    open_slide(Box::new(source), name).map_err(|error| JsError::new(&error.to_string()))
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|error| JsError::new(&error.to_string()))
}

fn set(object: &Object, key: &str, value: &JsValue) -> Result<(), JsError> {
    Reflect::set(object, &JsValue::from_str(key), value)
        .map(|_| ())
        .map_err(|_| JsError::new("failed to build the result object"))
}

/// An open slide file (see `slideOpen`). Call `free()` when done with it.
#[wasm_bindgen]
pub struct SlideHandle {
    slide: Slide,
}

#[wasm_bindgen]
impl SlideHandle {
    /// The format id ("aperio-svs", "tiff", "ome-tiff", "philips-tiff", "leica-scn", "ventana-bif", "hamamatsu-ndpi").
    #[wasm_bindgen(getter)]
    pub fn format(&self) -> String {
        self.slide.format.as_str().to_string()
    }

    /// The layout: describeWsiLayout's shape plus `vendor`.
    pub fn layout(&self) -> Result<JsSlideLayout, JsError> {
        Ok(to_js(&slide_layout_json(&self.slide))?.unchecked_into())
    }

    /// Tile (`column`, `row`) of a level (and optical path, default 0) as stored: a complete
    /// JPEG, a JPEG 2000 codestream or raw samples. Throws for a tile the file leaves out
    /// (see `hasTile`).
    #[wasm_bindgen(js_name = readTile)]
    pub fn read_tile(
        &self,
        #[wasm_bindgen(js_name = levelIndex)] level_index: usize,
        column: u32,
        row: u32,
        #[wasm_bindgen(js_name = opticalPath)] optical_path: Option<usize>,
    ) -> Result<JsSlideTile, JsError> {
        let tile = self
            .slide
            .read_tile(level_index, column, row, optical_path.unwrap_or(0))
            .map_err(|error| JsError::new(&error.to_string()))?;
        let object = Object::new();
        set(
            &object,
            "data",
            &Uint8Array::from(tile.data.as_slice()).into(),
        )?;
        set(
            &object,
            "transferSyntax",
            &JsValue::from_str(tile.transfer_syntax_uid),
        )?;
        Ok(JsValue::from(object).unchecked_into())
    }

    /// Whether the file holds tile (`column`, `row`) of the level.
    #[wasm_bindgen(js_name = hasTile)]
    pub fn has_tile(
        &self,
        #[wasm_bindgen(js_name = levelIndex)] level_index: usize,
        column: u32,
        row: u32,
        #[wasm_bindgen(js_name = opticalPath)] optical_path: Option<usize>,
    ) -> bool {
        self.slide
            .has_tile(level_index, column, row, optical_path.unwrap_or(0))
    }

    /// Extra image `index` (the label, overview or thumbnail at `layout().extras[index]`) as
    /// one frame: the stored JPEG / JPEG 2000 when it is one image, else raw samples.
    #[wasm_bindgen(js_name = readExtra)]
    pub fn read_extra(&self, index: usize) -> Result<JsSlideExtraImage, JsError> {
        let image = self
            .slide
            .read_extra(index)
            .map_err(|error| JsError::new(&error.to_string()))?;
        let object = Object::new();
        set(
            &object,
            "data",
            &Uint8Array::from(image.data.as_slice()).into(),
        )?;
        set(
            &object,
            "transferSyntax",
            &JsValue::from_str(image.pixel_format.transfer_syntax_uid),
        )?;
        set(&object, "columns", &JsValue::from(image.columns))?;
        set(&object, "rows", &JsValue::from(image.rows))?;
        set(
            &object,
            "samplesPerPixel",
            &JsValue::from(image.pixel_format.samples_per_pixel),
        )?;
        set(
            &object,
            "photometricInterpretation",
            &JsValue::from_str(image.pixel_format.photometric_interpretation),
        )?;
        set(
            &object,
            "bitsAllocated",
            &JsValue::from(image.pixel_format.bits_allocated),
        )?;
        Ok(JsValue::from(object).unchecked_into())
    }
}

/// Opens a vendor slide file through `readAt(offset, length) => Uint8Array` (synchronous; use
/// it in a worker). `size` is the file's size in bytes, `name` its file name (for detection and
/// messages). Reads the TIFF directories and one tile per level.
#[wasm_bindgen(js_name = slideOpen)]
pub fn slide_open(
    #[wasm_bindgen(js_name = readAt)] read_at: JsSlideReadAt,
    size: f64,
    name: String,
) -> Result<SlideHandle, JsError> {
    Ok(SlideHandle {
        slide: open(read_at, size, &name)?,
    })
}

/// Cheap detection from the first bytes of a file (16 bytes are enough with a telling file
/// name; with the first few KiB the first directory decides): the format id or `null`. Not a
/// promise that `slideOpen` succeeds (a plain `.tif` photo says "tiff").
#[wasm_bindgen(js_name = isSlideFile, unchecked_return_type = "string | null")]
pub fn is_slide_file(head: &[u8], name: String) -> JsValue {
    match detect_slide_format(head, &name) {
        Some(format) => JsValue::from_str(format),
        None => JsValue::NULL,
    }
}

struct JsSink {
    target: JsValue,
    begin: Function,
    write: Function,
    end: Function,
    patch: Option<Function>,
}

impl JsSink {
    fn new(sink: JsValue) -> Result<Self, JsError> {
        let method = |name: &str| -> Result<Function, JsError> {
            Reflect::get(&sink, &JsValue::from_str(name))
                .ok()
                .and_then(|f| f.dyn_into::<Function>().ok())
                .ok_or_else(|| JsError::new(&format!("sink.{name} must be a function")))
        };
        Ok(Self {
            begin: method("begin")?,
            write: method("write")?,
            end: method("end")?,
            patch: Reflect::get(&sink, &JsValue::from_str("patch"))
                .ok()
                .and_then(|f| f.dyn_into::<Function>().ok()),
            target: sink,
        })
    }
}

fn info_object(info: &SlideInstanceInfo) -> Object {
    let object = Object::new();
    let put = |key: &str, value: JsValue| {
        let _ = Reflect::set(&object, &JsValue::from_str(key), &value);
    };
    put("sopInstanceUid", JsValue::from_str(&info.sop_instance_uid));
    put("kind", JsValue::from_str(info.kind));
    if let Some(level) = info.level_index {
        put("levelIndex", JsValue::from(level as u32));
    }
    if let Some(extra) = info.extra_index {
        put("extraIndex", JsValue::from(extra as u32));
    }
    put(
        "transferSyntaxUid",
        JsValue::from_str(&info.transfer_syntax_uid),
    );
    put(
        "numberOfFrames",
        JsValue::from(info.number_of_frames as u32),
    );
    object
}

impl SlideSink for JsSink {
    fn begin(&mut self, info: &SlideInstanceInfo) -> io::Result<()> {
        self.begin
            .call1(&self.target, &info_object(info).into())
            .map(|_| ())
            .map_err(|error| io::Error::other(format!("sink.begin threw: {}", describe(&error))))
    }

    fn write(&mut self, chunk: &[u8]) -> io::Result<()> {
        // a copy: the sink may keep it
        let bytes = Uint8Array::from(chunk);
        self.write
            .call1(&self.target, &bytes.into())
            .map(|_| ())
            .map_err(|error| io::Error::other(format!("sink.write threw: {}", describe(&error))))
    }

    fn can_patch(&self) -> bool {
        self.patch.is_some()
    }

    fn patch(&mut self, offset: u64, chunk: &[u8]) -> io::Result<()> {
        let patch = self
            .patch
            .as_ref()
            .ok_or_else(|| io::Error::other("the sink has no patch method"))?;
        patch
            .call2(
                &self.target,
                &JsValue::from_f64(offset as f64),
                &Uint8Array::from(chunk).into(),
            )
            .map(|_| ())
            .map_err(|error| io::Error::other(format!("sink.patch threw: {}", describe(&error))))
    }

    fn end(&mut self) -> io::Result<()> {
        self.end
            .call0(&self.target)
            .map(|_| ())
            .map_err(|error| io::Error::other(format!("sink.end threw: {}", describe(&error))))
    }
}

/// The local time as DICOM DT.
fn local_now() -> String {
    let now = js_sys::Date::new_0();
    format!(
        "{:04}{:02}{:02}{:02}{:02}{:02}",
        now.get_full_year(),
        now.get_month() + 1,
        now.get_date(),
        now.get_hours(),
        now.get_minutes(),
        now.get_seconds()
    )
}

/// Converts a vendor slide file to DICOM VL Whole Slide Microscopy Image instances: one per
/// level, then the label / overview / thumbnail, each streamed into `sink` (`begin(info)`,
/// `write(chunk)`..., `end()`). JPEG and JPEG 2000 tiles are copied, never recompressed.
/// `attrsJson` is a JSON object of DICOM attributes for every instance (keyword, tag or path to
/// value: PatientID, StudyInstanceUID, AccessionNumber, ...); UIDs not given are generated
/// with `crypto.getRandomValues`. Returns what was written.
#[wasm_bindgen(js_name = convertSlide)]
pub fn convert_slide_js(
    #[wasm_bindgen(js_name = readAt)] read_at: JsSlideReadAt,
    size: f64,
    name: String,
    #[wasm_bindgen(js_name = attrsJson)] attrs_json: Option<String>,
    sink: JsSlideSink,
    options: Option<JsConvertSlideOptions>,
) -> Result<JsConvertedSlideInstances, JsError> {
    let slide = open(read_at, size, &name)?;
    let mut sink = JsSink::new(sink.into())?;
    let options_value: JsValue = options.map(Into::into).unwrap_or(JsValue::UNDEFINED);
    let get = |key: &str| -> JsValue {
        if options_value.is_object() {
            Reflect::get(&options_value, &JsValue::from_str(key)).unwrap_or(JsValue::UNDEFINED)
        } else {
            JsValue::UNDEFINED
        }
    };
    let raw_encoding = match get("rawEncoding").as_string() {
        None => RawTileEncoding::Native,
        Some(text) => RawTileEncoding::parse(&text).ok_or_else(|| {
            JsError::new(&format!(
                "options.rawEncoding {text:?}: expected native, jpeg2000 or htj2k"
            ))
        })?,
    };
    let include_extras = get("includeExtras").as_bool().unwrap_or(true);
    // fail early, with a clear message, when there is no crypto.getRandomValues
    crate::dicomdir::random_uid()?;
    let new_uid = || {
        crate::dicomdir::random_uid()
            .unwrap_or_else(|_| format!("2.25.{}", (js_sys::Math::random() * 1e30) as u128))
    };
    let mut convert_options = SlideConvertOptions::new(&new_uid);
    convert_options.attributes = attributes_from_json(attrs_json.as_deref().unwrap_or(""))
        .map_err(|error| JsError::new(&error.to_string()))?;
    convert_options.raw_encoding = raw_encoding;
    convert_options.include_extras = include_extras;
    convert_options.now = Some(local_now());
    let written = convert_slide(&slide, &convert_options, &mut sink)
        .map_err(|error| JsError::new(&error.to_string()))?;
    let out = js_sys::Array::new();
    for instance in written {
        let object = info_object(&instance.info);
        set(
            &object,
            "bytesWritten",
            &JsValue::from_f64(instance.bytes_written as f64),
        )?;
        out.push(&object);
    }
    Ok(JsValue::from(out).unchecked_into())
}
