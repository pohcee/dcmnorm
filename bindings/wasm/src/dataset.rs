//! The typed dataset API (`datasetRead`, `datasetWrite`, `datasetWriteHeader`, `datasetToJson`)
//! over `dcmnorm::dicom_io::dataset_api`, with the Node binding's element shapes.
//!
//! A source is a `Uint8Array` (copied into wasm memory) or a random-access object
//! `{ size, read(offset, length) }` whose `read` returns the bytes synchronously: in a browser
//! worker, `FileReaderSync` over `Blob.slice()` (or an OPFS sync access handle). It is read through
//! [`JsRandomAccess`], a `Read + Seek` adapter that asks for 64 KiB at a time, so reading a large
//! file's header until PixelData costs a handful of calls. Parsing stops at the PixelData header;
//! the callback may be asked for up to one 64 KiB chunk past it (read-ahead), never more.

use std::cell::RefCell;
use std::io::{Read, Seek, SeekFrom};
use std::rc::Rc;

use dcmnorm::dicom_io::{
    document_to_dicom_json, read_dataset_document, write_document, write_header, ApiError,
    BulkDataRef, BulkDataUriBuilder, BulkDataUriRequest, BulkSource, DatasetDocument,
    DatasetReadOptions, DatasetTree, DicomJsonBulkDataMode, DicomJsonExportOptions, DicomSource,
    TreeElement, TreeValue, WriteDocumentOptions, WriteHeaderOptions,
};
use dcmnorm_core::value::MAX_SEQUENCE_DEPTH;
use dcmnorm_core::VR;
use js_sys::{Array, ArrayBuffer, Function, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;

/// How much [`JsRandomAccess`] asks its source for at a time.
const CHUNK: usize = 64 * 1024;
/// The most a large read asks its source for in one call.
const MAX_READ: usize = 16 * 1024 * 1024;

#[wasm_bindgen(typescript_custom_section)]
const DATASET_TS_TYPES: &'static str = r#"
/**
 * A random-access source read synchronously, 64 KiB at a time (reads stop at most one chunk past
 * where parsing stops): `read(offset, length)` returns up to `length` bytes
 * starting at `offset` (fewer only at the end). In a worker: `{ size: file.size, read: (o, n) =>
 * new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(o, o + n))) }`.
 */
export interface RandomAccessSource {
  size: number;
  read(offset: number, length: number): Uint8Array | ArrayBuffer;
}

export type DatasetSource = Uint8Array | ArrayBuffer | RandomAccessSource;

/** A value left in the source: its offset and length there (-1: encapsulated, end unknown). */
export interface DatasetBulkDataRef {
  tag?: number;
  vr?: string;
  offset: number;
  length: number;
}

/**
 * One element, as the Node binding's DicomDataset iterates them. `type` says how `value` is held:
 * 'empty' (null), 'strings' (string[], text VRs), 'ints' ((number | bigint)[]: a number when exact, a bigint beyond
 * Number.MAX_SAFE_INTEGER, as SV/UV/UL... values can be; both are accepted back), 'doubles' (number[]),
 * 'tags' (number[]), 'bytes' (Uint8Array, little-endian), 'bulkData' (DatasetBulkDataRef),
 * 'fragments' ({ offsetTable: number[], fragments: Uint8Array[] }), 'sequence' (one
 * DatasetElement[] per item). When writing, `type` may be left out: it follows from the VR and
 * the value (a single string or number is one value).
 */
export interface DatasetElement {
  tag: number;
  vr: string;
  type?: 'empty' | 'strings' | 'ints' | 'doubles' | 'tags' | 'bytes' | 'bulkData' | 'fragments' | 'sequence';
  value: null | string | number | bigint | string[] | Array<number | bigint> | Uint8Array | DatasetBulkDataRef
    | { offsetTable: number[]; fragments: Uint8Array[] } | DatasetElement[][];
}

export interface DatasetDocument {
  transferSyntaxUid: string | null;
  /**
   * Where the top-level PixelData element (its tag) starts in the source, when the read left
   * PixelData there; null when the source can't be spliced (deflated, no File Meta Information,
   * no PixelData, or PixelData loaded). `datasetWriteHeader(doc)` followed by the source's bytes
   * from this offset is the edited file.
   */
  pixelDataElementOffset: number | null;
  /** File Meta Information as read (not written back: writing creates it). */
  fileMeta: DatasetElement[];
  /** Top-level elements in ascending tag order. */
  dataset: DatasetElement[];
}

export interface DatasetReadOptions {
  /**
   * Stop at the PixelData header: PixelData is a bulkData reference and nothing after it is
   * parsed. A RandomAccessSource is asked for 64 KiB at a time, so its `read` may be asked for up
   * to one chunk beyond the PixelData header (bounded read-ahead), never for the pixel data as a
   * whole.
   */
  untilPixelData?: boolean;
  /** Read bulk values (binary values over 32 bytes, PixelData) instead of referencing them. */
  loadBulkData?: boolean;
}

export interface DatasetWriteOptions {
  /** Where bulkData references are read from: the source the document was read from. */
  bulkDataSource?: DatasetSource;
  /** Transcode to this transfer syntax UID. */
  transferSyntax?: string;
}

export interface DatasetWriteHeaderOptions {
  /** Where bulkData references before PixelData are read from. */
  bulkDataSource?: DatasetSource;
  /** Start with the 128-byte zero preamble (default true); false: start at "DICM". */
  zeroPreamble?: boolean;
}

export interface DatasetToJsonOptions {
  includeTags?: number[];
  excludeTags?: number[];
  /** 'uri' (default): bulk values as BulkDataURI; 'inline': base64, read from bulkDataSource. */
  bulkData?: 'uri' | 'inline';
  bulkDataUriBase?: string;
  bulkDataUriBuilder?: (ref: DatasetBulkDataRef) => string;
  includeFileMeta?: boolean;
  keywordAndVM?: boolean;
  bulkDataSource?: DatasetSource;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "DatasetSource")]
    pub type JsDatasetSource;

    #[wasm_bindgen(typescript_type = "DatasetDocument")]
    pub type JsDatasetDocument;

    #[wasm_bindgen(typescript_type = "DatasetReadOptions | undefined")]
    pub type JsDatasetReadOptions;

    #[wasm_bindgen(typescript_type = "DatasetWriteOptions | undefined")]
    pub type JsDatasetWriteOptions;

    #[wasm_bindgen(typescript_type = "DatasetWriteHeaderOptions | undefined")]
    pub type JsDatasetWriteHeaderOptions;

    #[wasm_bindgen(typescript_type = "DatasetToJsonOptions | undefined")]
    pub type JsDatasetToJsonOptions;
}

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

/// A JS `Error` with the core error's `kind` (and transfer syntaxes), like the Node binding's
/// `DcmnormError`.
pub(crate) fn api_error(error: ApiError) -> JsValue {
    let js = js_sys::Error::new(&error.message);
    js.set_name("DcmnormError");
    let _ = Reflect::set(&js, &"kind".into(), &error.kind.name().into());
    if let Some(uid) = &error.source_transfer_syntax_uid {
        let _ = Reflect::set(&js, &"sourceTransferSyntaxUid".into(), &uid.into());
    }
    if let Some(uid) = &error.target_transfer_syntax_uid {
        let _ = Reflect::set(&js, &"targetTransferSyntaxUid".into(), &uid.into());
    }
    js.into()
}

pub(crate) fn argument_error(message: impl Into<String>) -> JsValue {
    api_error(ApiError::invalid_argument(message))
}

fn js_error_message(error: &JsValue) -> String {
    if let Some(error) = error.dyn_ref::<js_sys::Error>() {
        String::from(error.message())
    } else {
        error.as_string().unwrap_or_else(|| format!("{error:?}"))
    }
}

/// The first failure of a JS callback during a call: reported as the call's error, whatever the
/// library made of the I/O error it caused. It keeps that failure's message and, for a `source.read`
/// that threw, what it threw (the reported error's `cause`) together, per call: a wasm call made
/// from inside a callback has its own and can't clear or replace this one's.
#[derive(Clone, Default)]
pub(crate) struct Failure(Rc<RefCell<Option<Failed>>>);

/// A failure's message and what the callback threw, if it threw.
type Failed = (String, Option<JsValue>);

impl Failure {
    /// Records `message` unless the call already failed (the first failure is the one reported).
    pub(crate) fn note(&self, message: String) {
        self.note_with_cause(message, None);
    }

    /// As [`Failure::note`], with what the callback threw.
    pub(crate) fn note_with_cause(&self, message: String, cause: Option<JsValue>) {
        self.0.borrow_mut().get_or_insert((message, cause));
    }

    /// Takes the call's failure as the JS error `make` builds from its message, `cause` set when it has one.
    pub(crate) fn take_error(&self, make: impl FnOnce(&str) -> JsValue) -> Option<JsValue> {
        let (message, cause) = self.0.borrow_mut().take()?;
        let error = make(&message);
        if let Some(cause) = cause {
            let _ = Reflect::set(&error, &"cause".into(), &cause);
        }
        Some(error)
    }
}

pub(crate) fn finish<T>(result: Result<T, ApiError>, failure: &Failure) -> Result<T, JsValue> {
    if let Some(error) = failure.take_error(|message| api_error(ApiError::io(message.to_owned()))) {
        return Err(error);
    }
    result.map_err(api_error)
}

// -------------------------------------------------------------------------------------------
// Sources
// -------------------------------------------------------------------------------------------

/// `Read + Seek` over a JS `{ size, read(offset, length) }`, reading [`CHUNK`]s.
pub(crate) struct JsRandomAccess {
    target: JsValue,
    read: Function,
    size: u64,
    /// Where reads end: `size`, or less when the rest isn't there yet.
    readable: u64,
    /// Smaller reads fetch this much and keep it ([`CHUNK`]).
    read_ahead: usize,
    position: u64,
    cache: Vec<u8>,
    cache_start: u64,
    failure: Failure,
}

impl JsRandomAccess {
    fn fail(&self, message: String) -> std::io::Error {
        self.fail_with_cause(message, None)
    }

    fn fail_with_cause(&self, message: String, cause: Option<JsValue>) -> std::io::Error {
        self.failure.note_with_cause(message.clone(), cause);
        std::io::Error::other(message)
    }

    /// Asks the source for `out.len()` bytes at `offset` and copies what it returns straight into
    /// `out` (no temporary in wasm memory); returns how many bytes that was (at least one).
    fn fetch_into(&self, offset: u64, out: &mut [u8]) -> std::io::Result<usize> {
        let length = out.len();
        let value = self
            .read
            .call2(
                &self.target,
                &JsValue::from_f64(offset as f64),
                &JsValue::from_f64(length as f64),
            )
            .map_err(|error| {
                let message = format!(
                    "source.read({offset}, {length}) threw: {}",
                    js_error_message(&error)
                );
                // The cause goes with the message it explains: only the call's first failure is kept.
                self.fail_with_cause(message, Some(error))
            })?;
        let array = if let Some(array) = value.dyn_ref::<Uint8Array>() {
            array.clone()
        } else if value.is_instance_of::<ArrayBuffer>() {
            Uint8Array::new(&value)
        } else {
            return Err(self.fail(format!(
                "source.read({offset}, {length}) must return a Uint8Array or ArrayBuffer \
                 synchronously (a Promise can't be awaited here)"
            )));
        };
        let count = (array.length() as usize).min(length);
        if count == 0 {
            return Err(self.fail(format!(
                "source.read({offset}, {length}) returned no bytes before the end of the source \
                 ({} bytes)",
                self.size
            )));
        }
        array.subarray(0, count as u32).copy_to(&mut out[..count]);
        Ok(count)
    }
}

impl Read for JsRandomAccess {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() || self.position >= self.readable {
            return Ok(0);
        }
        let remaining = self.readable - self.position;
        let cache_end = self.cache_start + self.cache.len() as u64;
        if self.position < self.cache_start || self.position >= cache_end {
            if buffer.len() >= self.read_ahead {
                // a large read (a bulk value): straight into `buffer`, not cached, at most
                // MAX_READ per call so the source's own temporary stays bounded
                let wanted = (buffer.len() as u64).min(remaining).min(MAX_READ as u64) as usize;
                let count = self.fetch_into(self.position, &mut buffer[..wanted])?;
                self.position += count as u64;
                return Ok(count);
            }
            let wanted = (self.read_ahead as u64).min(remaining) as usize;
            let mut cache = std::mem::take(&mut self.cache);
            cache.resize(wanted, 0);
            let count = self.fetch_into(self.position, &mut cache)?;
            cache.truncate(count);
            self.cache = cache;
            self.cache_start = self.position;
        }
        let start = (self.position - self.cache_start) as usize;
        let count = buffer.len().min(self.cache.len() - start);
        buffer[..count].copy_from_slice(&self.cache[start..start + count]);
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for JsRandomAccess {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let target = match to {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::End(delta) => self.size.checked_add_signed(delta),
            SeekFrom::Current(delta) => self.position.checked_add_signed(delta),
        };
        let target = target.ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "seek before the start of the source",
            )
        })?;
        self.position = target;
        Ok(target)
    }
}

pub(crate) trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

pub(crate) enum SourceInput {
    Bytes(Vec<u8>),
    Random(JsRandomAccess),
}

impl SourceInput {
    pub(crate) fn parse(value: &JsValue, failure: &Failure, what: &str) -> Result<Self, JsValue> {
        if let Some(array) = value.dyn_ref::<Uint8Array>() {
            return Ok(Self::Bytes(array.to_vec()));
        }
        if value.is_instance_of::<ArrayBuffer>() {
            return Ok(Self::Bytes(Uint8Array::new(value).to_vec()));
        }
        let usage = || {
            argument_error(format!(
                "{what} is a Uint8Array, an ArrayBuffer or {{ size, read(offset, length) }}"
            ))
        };
        if !value.is_object() {
            return Err(usage());
        }
        let read = get(value, "read")?
            .and_then(|read| read.dyn_into::<Function>().ok())
            .ok_or_else(usage)?;
        let size = get(value, "size")?
            .and_then(|size| size.as_f64())
            .ok_or_else(usage)?;
        if !(size.is_finite()
            && size >= 0.0
            && size.fract() == 0.0
            && size <= 9.007_199_254_740_991e15)
        {
            return Err(argument_error(format!(
                "{what}.size must be a whole number of bytes, not {size}"
            )));
        }
        Ok(Self::Random(JsRandomAccess {
            target: value.clone(),
            read,
            size: size as u64,
            readable: size as u64,
            read_ahead: CHUNK,
            position: 0,
            cache: Vec::new(),
            cache_start: 0,
            failure: failure.clone(),
        }))
    }

    /// Never asks a random-access source for a byte at or past `available`, nor for more than is
    /// read (no read-ahead); its size stays the whole file's.
    pub(crate) fn limit_reads(&mut self, available: u64) {
        if let Self::Random(reader) = self {
            reader.readable = reader.size.min(available);
            reader.read_ahead = 0;
        }
    }

    /// The source as one `Read + Seek` (a `Cursor` over the bytes, or the random-access adapter).
    pub(crate) fn reader(&mut self) -> Box<dyn ReadSeek + '_> {
        match self {
            Self::Bytes(bytes) => Box::new(std::io::Cursor::new(bytes.as_slice())),
            Self::Random(reader) => Box::new(reader),
        }
    }

    /// The whole source in memory: the bytes as given, or every byte of a random-access source.
    pub(crate) fn into_bytes(self) -> std::io::Result<Vec<u8>> {
        match self {
            Self::Bytes(bytes) => Ok(bytes),
            Self::Random(mut reader) => {
                // A declared size wasm can't hold is an error, not an allocation failure abort.
                let too_large = || {
                    std::io::Error::other(format!(
                        "the source ({} bytes) is too large to read whole into memory",
                        reader.size
                    ))
                };
                let size = usize::try_from(reader.size).map_err(|_| too_large())?;
                let mut bytes = Vec::new();
                bytes.try_reserve_exact(size).map_err(|_| too_large())?;
                bytes.resize(size, 0);
                reader.seek(SeekFrom::Start(0))?;
                reader.read_exact(&mut bytes)?;
                Ok(bytes)
            }
        }
    }

    fn source(&mut self) -> DicomSource<'_> {
        match self {
            Self::Bytes(bytes) => DicomSource::Bytes(bytes),
            Self::Random(reader) => DicomSource::Seekable(reader),
        }
    }

    fn bulk_source(&mut self) -> BulkSource<'_> {
        match self {
            Self::Bytes(bytes) => BulkSource::Bytes(bytes),
            Self::Random(reader) => BulkSource::seekable(reader),
        }
    }
}

fn optional_bulk_source(
    options: &JsValue,
    failure: &Failure,
) -> Result<Option<SourceInput>, JsValue> {
    match get(options, "bulkDataSource")? {
        Some(value) => SourceInput::parse(&value, failure, "bulkDataSource").map(Some),
        None => Ok(None),
    }
}

// -------------------------------------------------------------------------------------------
// Options
// -------------------------------------------------------------------------------------------

/// `object[key]`: `None` when the object isn't an object or the member is absent, undefined or
/// null. An exception thrown by a getter is the caller's error, never taken for "absent".
pub(crate) fn get(object: &JsValue, key: &str) -> Result<Option<JsValue>, JsValue> {
    if !object.is_object() && !object.is_function() {
        return Ok(None);
    }
    let value = Reflect::get(object, &key.into())?;
    Ok((!value.is_undefined() && !value.is_null()).then_some(value))
}

fn get_bool(options: &JsValue, key: &str, default: bool) -> Result<bool, JsValue> {
    match get(options, key)? {
        None => Ok(default),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| argument_error(format!("options.{key} must be a boolean"))),
    }
}

pub(crate) fn get_string(options: &JsValue, key: &str) -> Result<Option<String>, JsValue> {
    match get(options, key)? {
        None => Ok(None),
        Some(value) => value
            .as_string()
            .map(Some)
            .ok_or_else(|| argument_error(format!("options.{key} must be a string"))),
    }
}

fn get_tags(options: &JsValue, key: &str) -> Result<Vec<u32>, JsValue> {
    match get(options, key)? {
        None => Ok(Vec::new()),
        Some(value) => {
            let array = value
                .dyn_into::<Array>()
                .map_err(|_| argument_error(format!("options.{key} must be an array of tags")))?;
            array.iter().map(|tag| to_u32(&tag, key)).collect()
        }
    }
}

fn to_u32(value: &JsValue, what: &str) -> Result<u32, JsValue> {
    value
        .as_f64()
        .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v <= f64::from(u32::MAX))
        .map(|v| v as u32)
        .ok_or_else(|| argument_error(format!("{what}: {value:?} is not a tag (a 32-bit number)")))
}

// -------------------------------------------------------------------------------------------
// Document <-> JS
// -------------------------------------------------------------------------------------------

fn set(object: &Object, key: &str, value: &JsValue) {
    let _ = Reflect::set(object, &key.into(), value);
}

fn numbers(values: impl Iterator<Item = f64>) -> JsValue {
    values.map(JsValue::from_f64).collect::<Array>().into()
}

fn bytes_js(bytes: &[u8]) -> JsValue {
    Uint8Array::from(bytes).into()
}

fn tree_to_js(tree: &DatasetTree) -> Array {
    tree.elements.iter().map(element_to_js).collect()
}

fn element_to_js(element: &TreeElement) -> JsValue {
    let object = Object::new();
    set(&object, "tag", &JsValue::from_f64(f64::from(element.tag)));
    set(&object, "vr", &element.vr.to_string().into());
    let (kind, value): (&str, JsValue) = match &element.value {
        TreeValue::Empty => ("empty", JsValue::NULL),
        TreeValue::Strings(values) => (
            "strings",
            values.iter().map(JsValue::from).collect::<Array>().into(),
        ),
        TreeValue::Ints(values) => (
            "ints",
            values
                .iter()
                .map(|v| int_to_js(element.vr, *v))
                .collect::<Array>()
                .into(),
        ),
        TreeValue::Doubles(values) => ("doubles", numbers(values.iter().copied())),
        TreeValue::Tags(values) => ("tags", numbers(values.iter().map(|v| f64::from(*v)))),
        TreeValue::Bytes(bytes) => ("bytes", bytes_js(bytes)),
        TreeValue::BulkRef(reference) => {
            let value = Object::new();
            set(&value, "tag", &JsValue::from_f64(f64::from(element.tag)));
            set(&value, "vr", &element.vr.to_string().into());
            set(
                &value,
                "offset",
                &JsValue::from_f64(reference.offset as f64),
            );
            set(
                &value,
                "length",
                &JsValue::from_f64(reference.length.map(|l| l as f64).unwrap_or(-1.0)),
            );
            ("bulkData", value.into())
        }
        TreeValue::Fragments {
            offset_table,
            fragments,
        } => {
            let value = Object::new();
            set(
                &value,
                "offsetTable",
                &numbers(offset_table.iter().map(|v| f64::from(*v))),
            );
            set(
                &value,
                "fragments",
                &fragments
                    .iter()
                    .map(|fragment| bytes_js(fragment))
                    .collect::<Array>()
                    .into(),
            );
            ("fragments", value.into())
        }
        TreeValue::Sequence(items) => (
            "sequence",
            items
                .iter()
                .map(|item| JsValue::from(tree_to_js(item)))
                .collect::<Array>()
                .into(),
        ),
    };
    set(&object, "type", &kind.into());
    set(&object, "value", &value);
    object.into()
}

fn document_to_js(document: &DatasetDocument) -> JsValue {
    let object = Object::new();
    set(
        &object,
        "transferSyntaxUid",
        &if document.transfer_syntax_uid.is_empty() {
            JsValue::NULL
        } else {
            document.transfer_syntax_uid.as_str().into()
        },
    );
    set(
        &object,
        "pixelDataElementOffset",
        &document
            .pixel_data_element_offset
            .map(|offset| JsValue::from_f64(offset as f64))
            .unwrap_or(JsValue::NULL),
    );
    set(&object, "fileMeta", &tree_to_js(&document.file_meta).into());
    set(&object, "dataset", &tree_to_js(&document.dataset).into());
    object.into()
}

fn js_to_document(value: &JsValue) -> Result<DatasetDocument, JsValue> {
    if !value.is_object() {
        return Err(argument_error(
            "a document is { transferSyntaxUid, dataset, fileMeta? } as datasetRead returns it",
        ));
    }
    let transfer_syntax_uid = match get(value, "transferSyntaxUid")? {
        None => String::new(),
        Some(uid) => uid
            .as_string()
            .ok_or_else(|| argument_error("document.transferSyntaxUid must be a string"))?,
    };
    let tree = |key: &str| match get(value, key)? {
        None => Ok(DatasetTree::default()),
        Some(elements) => js_to_tree(&elements, key, 0),
    };
    Ok(DatasetDocument {
        transfer_syntax_uid,
        file_meta: tree("fileMeta")?,
        dataset: tree("dataset")?,
        pixel_data_element_offset: None,
    })
}

fn js_to_tree(value: &JsValue, path: &str, depth: usize) -> Result<DatasetTree, JsValue> {
    if depth > MAX_SEQUENCE_DEPTH {
        return Err(argument_error(format!(
            "sequences nest too deeply: at most {MAX_SEQUENCE_DEPTH} can be inside each other"
        )));
    }
    let elements = value
        .dyn_ref::<Array>()
        .ok_or_else(|| argument_error(format!("{path} must be an array of elements")))?;
    let mut tree = DatasetTree::default();
    for (index, element) in elements.iter().enumerate() {
        let element = js_to_element(&element, &format!("{path}[{index}]"), depth)?;
        tree.insert(element);
    }
    Ok(tree)
}

fn hex8(tag: u32) -> String {
    format!("{tag:08X}")
}

fn js_to_element(value: &JsValue, path: &str, depth: usize) -> Result<TreeElement, JsValue> {
    if !value.is_object() {
        return Err(argument_error(format!(
            "{path} must be an element {{ tag, vr, value }}"
        )));
    }
    let tag = to_u32(
        &get(value, "tag")?.unwrap_or(JsValue::UNDEFINED),
        &format!("{path}.tag"),
    )?;
    let path = format!("{path} ({})", hex8(tag));
    let vr_text = get(value, "vr")?
        .and_then(|vr| vr.as_string())
        .ok_or_else(|| {
            argument_error(format!("{path}.vr must be a VR string ('PN', 'SQ', ...)"))
        })?;
    let vr: VR = vr_text
        .parse()
        .map_err(|_| argument_error(format!("{path}: unknown VR '{vr_text}'")))?;
    let raw = get(value, "value")?;
    let kind = match get(value, "type")? {
        Some(kind) => kind
            .as_string()
            .ok_or_else(|| argument_error(format!("{path}.type must be a string")))?,
        None => infer_kind(vr, raw.as_ref())?.to_owned(),
    };
    let raw = raw.unwrap_or(JsValue::NULL);
    let list = |raw: &JsValue| -> Vec<JsValue> {
        match raw.dyn_ref::<Array>() {
            Some(array) => array.iter().collect(),
            None => vec![raw.clone()],
        }
    };
    let number = |item: &JsValue| {
        item.as_f64()
            .ok_or_else(|| argument_error(format!("{path}: {item:?} is not a number")))
    };
    let value = match kind.as_str() {
        "empty" => TreeValue::Empty,
        "strings" => TreeValue::Strings(
            list(&raw)
                .iter()
                .map(|item| {
                    item.as_string()
                        .or_else(|| item.as_f64().map(|v| v.to_string()))
                        .or_else(|| {
                            item.dyn_ref::<js_sys::BigInt>()
                                .and_then(|v| v.to_string(10).ok())
                                .map(String::from)
                        })
                        .or_else(|| item.is_null().then(String::new))
                        .ok_or_else(|| argument_error(format!("{path}: {item:?} is not text")))
                })
                .collect::<Result<_, _>>()?,
        ),
        "ints" => TreeValue::Ints(
            list(&raw)
                .iter()
                .map(|item| int_from_js(vr, item, &path))
                .collect::<Result<_, _>>()?,
        ),
        "doubles" => TreeValue::Doubles(list(&raw).iter().map(number).collect::<Result<_, _>>()?),
        "tags" => TreeValue::Tags(
            list(&raw)
                .iter()
                .map(|item| to_u32(item, &path))
                .collect::<Result<_, _>>()?,
        ),
        "bytes" => {
            TreeValue::Bytes(js_bytes(&raw).ok_or_else(|| {
                argument_error(format!("{path}: a 'bytes' value is a Uint8Array"))
            })?)
        }
        "bulkData" => {
            let offset = get(&raw, "offset")?
                .and_then(|v| v.as_f64())
                .filter(|v| *v >= 0.0 && v.fract() == 0.0)
                .ok_or_else(|| argument_error(format!("{path}: bulkData needs an offset")))?;
            let length = get(&raw, "length")?
                .and_then(|v| v.as_f64())
                .unwrap_or(-1.0);
            TreeValue::BulkRef(BulkDataRef {
                offset: offset as u64,
                length: (length >= 0.0).then_some(length as u64),
            })
        }
        "fragments" => {
            let offset_table = match get(&raw, "offsetTable")? {
                Some(table) => list(&table)
                    .iter()
                    .map(|v| to_u32(v, &path))
                    .collect::<Result<_, _>>()?,
                None => Vec::new(),
            };
            let fragments = list(&get(&raw, "fragments")?.unwrap_or(Array::new().into()))
                .iter()
                .map(|fragment| {
                    js_bytes(fragment).ok_or_else(|| {
                        argument_error(format!("{path}: each fragment is a Uint8Array"))
                    })
                })
                .collect::<Result<_, _>>()?;
            TreeValue::Fragments {
                offset_table,
                fragments,
            }
        }
        "sequence" => {
            let items = raw
                .dyn_ref::<Array>()
                .ok_or_else(|| {
                    argument_error(format!(
                        "{path}: a sequence value is an array of items, each an array of elements"
                    ))
                })?
                .iter()
                .enumerate()
                .map(|(index, item)| js_to_tree(&item, &format!("{path}[{index}]"), depth + 1))
                .collect::<Result<_, _>>()?;
            TreeValue::Sequence(items)
        }
        other => {
            return Err(argument_error(format!(
                "{path}: unknown value type '{other}'"
            )))
        }
    };
    Ok(TreeElement { tag, vr, value })
}

fn js_bytes(value: &JsValue) -> Option<Vec<u8>> {
    if let Some(array) = value.dyn_ref::<Uint8Array>() {
        Some(array.to_vec())
    } else if value.is_instance_of::<ArrayBuffer>() {
        Some(Uint8Array::new(value).to_vec())
    } else {
        None
    }
}

/// The value type of an element given without one, from its VR and value.
fn infer_kind(vr: VR, value: Option<&JsValue>) -> Result<&'static str, JsValue> {
    let Some(value) = value else {
        return Ok("empty");
    };
    if value.dyn_ref::<Array>().is_some_and(|a| a.length() == 0) {
        return Ok("empty");
    }
    if vr == VR::SQ {
        return Ok("sequence");
    }
    if value.dyn_ref::<Uint8Array>().is_some() || value.is_instance_of::<ArrayBuffer>() {
        return Ok("bytes");
    }
    if value.is_object() && value.dyn_ref::<Array>().is_none() {
        return Ok(if get(value, "fragments")?.is_some() {
            "fragments"
        } else {
            "bulkData"
        });
    }
    Ok(match vr {
        VR::FL | VR::FD => "doubles",
        VR::AT => "tags",
        VR::SS | VR::US | VR::SL | VR::UL | VR::SV | VR::UV => "ints",
        _ => "strings",
    })
}

/// `Number.MAX_SAFE_INTEGER`: integers up to this are exact as JS numbers.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// One integer value as JS: a number when it is exact as one, else a `bigint`. UV values are
/// unsigned 64-bit (the tree holds them as `i64` bit patterns).
fn int_to_js(vr: VR, value: i64) -> JsValue {
    if vr == VR::UV {
        let value = value as u64;
        if value <= MAX_SAFE_INTEGER {
            JsValue::from_f64(value as f64)
        } else {
            js_sys::BigInt::from(value).into()
        }
    } else if value.unsigned_abs() <= MAX_SAFE_INTEGER {
        JsValue::from_f64(value as f64)
    } else {
        js_sys::BigInt::from(value).into()
    }
}

/// One integer value from JS: a whole number, or a `bigint` (exact; up to 2^64 - 1 for UV).
fn int_from_js(vr: VR, item: &JsValue, path: &str) -> Result<i64, JsValue> {
    if item.is_bigint() {
        let exact = if vr == VR::UV {
            u64::try_from(item.clone()).map(|v| v as i64).ok()
        } else {
            i64::try_from(item.clone()).ok()
        };
        return exact
            .ok_or_else(|| argument_error(format!("{path}: {item:?} is out of range for {vr}")));
    }
    let v = item
        .as_f64()
        .ok_or_else(|| argument_error(format!("{path}: {item:?} is not a number")))?;
    if v.fract() != 0.0 || !v.is_finite() {
        return Err(argument_error(format!("{path}: {v} is not an integer")));
    }
    Ok(v as i64)
}

// -------------------------------------------------------------------------------------------
// The API
// -------------------------------------------------------------------------------------------

/// Reads a DICOM source into a document (see the `DatasetDocument` type). `source` is a
/// `Uint8Array` or a random-access `{ size, read(offset, length) }` read synchronously; with
/// `untilPixelData` parsing stops at the PixelData header (the source's `read` may be asked for
/// up to one 64 KiB chunk past it). A data set without File Meta Information, or a deflated one,
/// is read in full; any other Part 10 source that can't be read until PixelData (truncated,
/// malformed) is an error rather than a full read.
#[wasm_bindgen(js_name = datasetRead)]
pub fn dataset_read(
    source: JsDatasetSource,
    options: Option<JsDatasetReadOptions>,
) -> Result<JsDatasetDocument, JsValue> {
    let options: JsValue = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let read_options = DatasetReadOptions {
        until_pixel_data: get_bool(&options, "untilPixelData", false)?,
        load_bulk_data: get_bool(&options, "loadBulkData", false)?,
    };
    let failure = Failure::default();
    let mut input = SourceInput::parse(&source.into(), &failure, "source")?;
    let document = finish(
        read_dataset_document(input.source(), read_options),
        &failure,
    )?;
    Ok(document_to_js(&document).unchecked_into())
}

/// Writes a document as a Part 10 file (File Meta Information created for it), its bulkData
/// references read from `options.bulkDataSource`; `options.transferSyntax` transcodes.
#[wasm_bindgen(js_name = datasetWrite)]
pub fn dataset_write(
    document: JsDatasetDocument,
    options: Option<JsDatasetWriteOptions>,
) -> Result<Uint8Array, JsValue> {
    let options: JsValue = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let document = js_to_document(&document.into())?;
    let transfer_syntax = get_string(&options, "transferSyntax")?;
    let failure = Failure::default();
    let mut bulk = optional_bulk_source(&options, &failure)?;
    let bulk_source = bulk
        .as_mut()
        .map(SourceInput::bulk_source)
        .unwrap_or(BulkSource::None);
    let mut out = Vec::new();
    let result = write_document(
        &document,
        &bulk_source,
        &WriteDocumentOptions {
            transfer_syntax_uid: transfer_syntax.as_deref(),
        },
        &mut out,
    );
    finish(result, &failure)?;
    Ok(Uint8Array::from(out.as_slice()))
}

/// The header of a document as Part 10 bytes: preamble (zeros), DICM, File Meta Information
/// and every element before PixelData, in the document's transfer syntax. With
/// `pixelDataElementOffset` from `datasetRead`, these bytes followed by the source's bytes from
/// that offset are the edited file, its PixelData untouched.
#[wasm_bindgen(js_name = datasetWriteHeader)]
pub fn dataset_write_header(
    document: JsDatasetDocument,
    options: Option<JsDatasetWriteHeaderOptions>,
) -> Result<Uint8Array, JsValue> {
    let options: JsValue = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let document = js_to_document(&document.into())?;
    let zero_preamble = get_bool(&options, "zeroPreamble", true)?;
    let failure = Failure::default();
    let mut bulk = optional_bulk_source(&options, &failure)?;
    let bulk_source = bulk
        .as_mut()
        .map(SourceInput::bulk_source)
        .unwrap_or(BulkSource::None);
    let header = finish(
        write_header(
            &document,
            &bulk_source,
            &WriteHeaderOptions { zero_preamble },
        ),
        &failure,
    )?;
    Ok(Uint8Array::from(header.as_slice()))
}

/// PS3.18 Annex F DICOM JSON of a document, as a string.
#[wasm_bindgen(js_name = datasetToJson)]
pub fn dataset_to_json(
    document: JsDatasetDocument,
    options: Option<JsDatasetToJsonOptions>,
) -> Result<String, JsValue> {
    let options: JsValue = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let document = js_to_document(&document.into())?;
    let bulk_data_mode = match get_string(&options, "bulkData")?.as_deref() {
        None | Some("uri") => DicomJsonBulkDataMode::Uri,
        Some("inline") => DicomJsonBulkDataMode::InlineBinary,
        Some(other) => {
            return Err(argument_error(format!(
                "invalid bulkData '{other}'; expected 'uri' or 'inline'"
            )))
        }
    };
    let include_tags = get_tags(&options, "includeTags")?;
    let exclude_tags = get_tags(&options, "excludeTags")?;
    let base = get_string(&options, "bulkDataUriBase")?;
    let builder_fn = match get(&options, "bulkDataUriBuilder")? {
        None => None,
        Some(value) => Some(
            value
                .dyn_into::<Function>()
                .map_err(|_| argument_error("options.bulkDataUriBuilder must be a function"))?,
        ),
    };
    let failure = Failure::default();
    let build_uri = |request: &BulkDataUriRequest| -> String {
        let Some(builder) = &builder_fn else {
            return String::new();
        };
        let reference = Object::new();
        let tag = (u32::from(request.tag.group()) << 16) | u32::from(request.tag.element());
        set(&reference, "tag", &JsValue::from_f64(f64::from(tag)));
        set(&reference, "vr", &request.vr.to_string().into());
        set(
            &reference,
            "offset",
            &JsValue::from_f64(request.offset as f64),
        );
        set(
            &reference,
            "length",
            &JsValue::from_f64(request.length.map(|l| l as f64).unwrap_or(-1.0)),
        );
        match builder.call1(&JsValue::NULL, &reference) {
            Ok(uri) => uri.as_string().unwrap_or_else(|| {
                failure.note("bulkDataUriBuilder must return a string".to_owned());
                String::new()
            }),
            Err(error) => {
                failure.note(format!(
                    "bulkDataUriBuilder threw: {}",
                    js_error_message(&error)
                ));
                String::new()
            }
        }
    };
    let mut bulk = optional_bulk_source(&options, &failure)?;
    let bulk_source = bulk
        .as_mut()
        .map(SourceInput::bulk_source)
        .unwrap_or(BulkSource::None);
    let export = DicomJsonExportOptions {
        include_tags: &include_tags,
        exclude_tags: &exclude_tags,
        bulk_data_mode,
        bulk_data_uri_base: base.as_deref(),
        bulk_data_uri_builder: builder_fn
            .is_some()
            .then_some(BulkDataUriBuilder(&build_uri)),
        include_file_meta: get_bool(&options, "includeFileMeta", false)?,
        keyword_and_vm: get_bool(&options, "keywordAndVM", false)?,
    };
    let json = document_to_dicom_json(&document, &bulk_source, &export);
    finish(json, &failure)
}
