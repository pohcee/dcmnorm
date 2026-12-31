//! The in-memory DICOM object tree ([`InMemDicomObject`]) and its element type.
//!
//! Elements are stored as a `Vec<InMemElement>` kept sorted by tag, not a `BTreeMap`/`HashMap` -
//! see the crate README for why. `.get`/`.element` use binary search; `.put` uses a binary
//! search to find the insertion point, so lookups stay O(log n) even though insertion is O(n)
//! (objects are built once via a single ordered parse pass, then queried many times - the right
//! tradeoff for this access pattern).

use std::io::{Read, Write};

use dcmnorm_core::header::{DataElement, HasLength, Header, Tag};
use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence, Value, C, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{ops::AttributeOp, PrimitiveValue, VR};
use dcmnorm_encoding::transfer_syntax::{Codec, TransferSyntax};
use dcmnorm_parser::dataset::read::DataSetReaderOptions;
use dcmnorm_parser::dataset::{DataSetReader, DataSetWriter, DataToken};

use crate::error::{ReadError, WriteError};

/// The pixel data fragment type used by [`InMemDicomObject`] - a plain owned byte buffer.
pub type InMemFragment = Vec<u8>;

/// A data element within an [`InMemDicomObject`] tree (a primitive value, a nested sequence of
/// further `InMemDicomObject`s, or an encapsulated pixel data fragment sequence).
pub type InMemElement = DataElement<InMemDicomObject, InMemFragment>;

/// An in-memory DICOM data set: a flat, tag-ordered list of elements, each of which may itself
/// contain a nested list (for `SQ` values).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InMemDicomObject {
    elements: Vec<InMemElement>,
}

impl HasLength for InMemDicomObject {
    fn length(&self) -> dcmnorm_core::header::Length {
        dcmnorm_core::header::Length::UNDEFINED
    }
}

impl InMemDicomObject {
    /// An empty object with no elements.
    pub fn new_empty() -> Self {
        InMemDicomObject {
            elements: Vec::new(),
        }
    }

    /// Build an object directly from a list of elements, sorting them into tag order.
    /// Matches `dicom_object::InMemDicomObject::from_element_iter`.
    pub fn from_element_iter<T>(iter: T) -> Self
    where
        T: IntoIterator<Item = InMemElement>,
    {
        let mut elements: Vec<InMemElement> = iter.into_iter().collect();
        elements.sort_by_key(|e| e.tag());
        InMemDicomObject { elements }
    }

    /// Build a DIMSE command set from a list of elements, all of group 0000 with primitive values. Command sets are
    /// always Implicit VR Little Endian on the wire (PS3.7 6.3.1). The Command Group Length (0000,0000) that every
    /// command has to start with is added here, or replaced: the number of bytes of all the elements after it. Don't
    /// add elements to the result, as the length would no longer be right.
    pub fn command_from_element_iter<T>(iter: T) -> Self
    where
        T: IntoIterator<Item = InMemElement>,
    {
        const GROUP_LENGTH: Tag = Tag(0x0000, 0x0000);
        let mut command =
            Self::from_element_iter(iter.into_iter().filter(|e| e.tag() != GROUP_LENGTH));
        let length: usize = command
            .elements
            .iter()
            .map(|element| {
                let value = element.value().primitive();
                let length = value.map_or(0, PrimitiveValue::calculate_byte_len);
                // Tag and length, and the value padded to an even length.
                8 + length.next_multiple_of(2)
            })
            .sum();
        let length = DataElement::new(GROUP_LENGTH, VR::UL, PrimitiveValue::from(length as u32));
        command.elements.insert(0, length);
        command
    }

    fn binary_search(&self, tag: Tag) -> Result<usize, usize> {
        self.elements.binary_search_by_key(&tag, |e| e.tag())
    }

    /// Look up an element by tag. Returns `None` if absent.
    pub fn get(&self, tag: Tag) -> Option<&InMemElement> {
        self.binary_search(tag).ok().map(|i| &self.elements[i])
    }

    /// Look up a mutable element by tag. Returns `None` if absent.
    pub fn get_mut(&mut self, tag: Tag) -> Option<&mut InMemElement> {
        self.binary_search(tag).ok().map(|i| &mut self.elements[i])
    }

    /// Look up an element by tag, returning a `Result` (an `Err` with a descriptive message on
    /// absence) rather than `Option` - for call sites that want to `?`-propagate a hard failure
    /// on a required element.
    pub fn element(&self, tag: Tag) -> Result<&InMemElement, MissingElementError> {
        self.get(tag).ok_or(MissingElementError { tag })
    }

    /// Insert or replace a text element by tag and VR, creating it if absent. A thin
    /// convenience wrapper around [`Self::put`] for DIMSE command/identifier construction and the
    /// like. `vr` must be a text VR: the characters are stored as they are, so in a binary VR such
    /// as `US` they would be read back as other numbers.
    pub fn put_str(&mut self, tag: Tag, vr: VR, value: impl Into<String>) {
        self.put(DataElement::new(
            tag,
            vr,
            PrimitiveValue::from(value.into()),
        ));
    }

    /// Insert or replace an element, keeping the element list in tag order.
    pub fn put(&mut self, element: InMemElement) {
        match self.binary_search(element.tag()) {
            Ok(i) => self.elements[i] = element,
            Err(i) => self.elements.insert(i, element),
        }
    }

    /// Remove an element by tag. Returns whether an element was actually present.
    pub fn remove_element(&mut self, tag: Tag) -> bool {
        match self.binary_search(tag) {
            Ok(i) => {
                self.elements.remove(i);
                true
            }
            Err(_) => false,
        }
    }

    /// Iterate over all elements, in tag order.
    pub fn iter(&self) -> impl Iterator<Item = &InMemElement> {
        self.elements.iter()
    }

    /// Iterate over all elements, in tag order, to change their values. The tags must stay.
    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut InMemElement> {
        self.elements.iter_mut()
    }

    /// The number of top-level elements in this object.
    pub fn len(&self) -> usize {
        self.elements.len()
    }

    pub fn is_empty(&self) -> bool {
        self.elements.is_empty()
    }

    /// Apply an attribute mutation, as returned by a pixel data encoder after transcoding (e.g.
    /// a Photometric Interpretation or Planar Configuration adjustment required by the new
    /// transfer syntax).
    ///
    /// # Errors
    ///
    /// Returns [`ApplyOpError::UnsupportedSelector`] if `op`'s selector is not a single
    /// top-level tag. dcmnorm only ever applies single-step, top-level selectors today
    /// (confirmed by its own usage in `io.rs` - pixel data codec post-transcode attribute
    /// patches never target nested sequences), so a full attribute-selector-path walk isn't
    /// implemented here - but a caller that *does* build one of those selectors should get a
    /// clear error, not have the operation silently do nothing.
    pub fn apply(&mut self, op: AttributeOp) -> Result<(), ApplyOpError> {
        use dcmnorm_core::ops::{AttributeAction, AttributeSelectorStep};

        let AttributeSelectorStep::Tag(tag) = *op.selector.first_step() else {
            return Err(ApplyOpError::UnsupportedSelector);
        };
        let current_vr = || self.get(tag).map(|e| e.vr()).unwrap_or(VR::UN);

        match op.action {
            AttributeAction::Remove => {
                self.remove_element(tag);
            }
            AttributeAction::Empty => {
                self.put(DataElement::new(tag, current_vr(), PrimitiveValue::Empty));
            }
            AttributeAction::SetVr(vr) => {
                if let Some(element) = self.get(tag) {
                    let value = element.value().clone();
                    self.put(DataElement::new(tag, vr, value));
                }
            }
            AttributeAction::Set(value) => {
                self.put(DataElement::new(tag, vr_for_action_value(&value), value));
            }
            AttributeAction::SetIfMissing(value) if self.get(tag).is_none() => {
                self.put(DataElement::new(tag, vr_for_action_value(&value), value));
            }
            AttributeAction::SetStr(s) => {
                self.put(DataElement::new(
                    tag,
                    current_vr(),
                    PrimitiveValue::from(s.into_owned()),
                ));
            }
            AttributeAction::SetStrIfMissing(s) if self.get(tag).is_none() => {
                self.put(DataElement::new(
                    tag,
                    VR::CS,
                    PrimitiveValue::from(s.into_owned()),
                ));
            }
            AttributeAction::Replace(value) if self.get(tag).is_some() => {
                self.put(DataElement::new(tag, vr_for_action_value(&value), value));
            }
            AttributeAction::ReplaceStr(s) if self.get(tag).is_some() => {
                self.put(DataElement::new(
                    tag,
                    current_vr(),
                    PrimitiveValue::from(s.into_owned()),
                ));
            }
            _ => {}
        }
        Ok(())
    }

    /// Attach a [`FileMetaTable`] built from a [`crate::FileMetaTableBuilder`], producing a
    /// [`crate::FileDicomObject`].
    pub fn with_meta(
        self,
        builder: crate::FileMetaTableBuilder,
    ) -> Result<crate::FileDicomObject<Self>, crate::error::WithMetaError> {
        let meta = builder.build()?;
        Ok(crate::FileDicomObject { meta, object: self })
    }

    /// Read a bare data set (no Part 10 preamble/meta group) from `source`, using the given
    /// transfer syntax.
    ///
    /// A dataset-level transfer syntax (currently just Deflated Explicit VR Little Endian) needs
    /// its own byte-stream transform applied *before* element decoding even starts - unlike a
    /// pixel-data codec, which only ever touches one element's value. `source` is always boxed
    /// (not just when a codec applies) so this function has one concrete reader type to build a
    /// `DataSetReader` over regardless of transfer syntax.
    pub fn read_dataset_with_ts<'r, R: Read + 'r>(
        source: R,
        ts: &TransferSyntax,
    ) -> Result<Self, ReadError> {
        Self::read_dataset_with_ts_options(source, ts, DataSetReaderOptions::default())
    }

    /// [`Self::read_dataset_with_ts`] with explicit reader options, e.g.
    /// [`DataSetReaderOptions::flexible_decoding`].
    pub fn read_dataset_with_ts_options<'r, R: Read + 'r>(
        source: R,
        ts: &TransferSyntax,
        options: DataSetReaderOptions,
    ) -> Result<Self, ReadError> {
        Self::read_dataset_with_ts_cs_options(
            source,
            ts,
            dcmnorm_encoding::text::SpecificCharacterSet::default(),
            options,
        )
    }

    /// Like [`Self::read_dataset_with_ts`], seeded with an initial [`SpecificCharacterSet`]
    /// (e.g. when resuming a stream to read trailing elements after `PixelData`).
    pub fn read_dataset_with_ts_cs<'r, R: Read + 'r>(
        source: R,
        ts: &TransferSyntax,
        cs: dcmnorm_encoding::text::SpecificCharacterSet,
    ) -> Result<Self, ReadError> {
        Self::read_dataset_with_ts_cs_options(source, ts, cs, DataSetReaderOptions::default())
    }

    fn read_dataset_with_ts_cs_options<'r, R: Read + 'r>(
        source: R,
        ts: &TransferSyntax,
        cs: dcmnorm_encoding::text::SpecificCharacterSet,
        options: DataSetReaderOptions,
    ) -> Result<Self, ReadError> {
        let source: Box<dyn Read + 'r> = match ts.codec() {
            Codec::Dataset(Some(adapter)) => adapter.adapt_reader(Box::new(source)),
            _ => Box::new(source),
        };
        let mut reader = DataSetReader::new_with_ts_cs_options(source, ts, cs, options)
            .map_err(|source| ReadError::Dataset { source })?;
        build_dataset(&mut reader, false)
    }

    /// Returns the [`SpecificCharacterSet`] declared by `(0008,0005)` in this object, or the
    /// default character set if absent or unrecognized.
    pub fn specific_character_set(&self) -> dcmnorm_encoding::text::SpecificCharacterSet {
        const SPECIFIC_CHARACTER_SET: Tag = Tag(0x0008, 0x0005);
        match self.get(SPECIFIC_CHARACTER_SET).map(|e| e.value()) {
            Some(Value::Primitive(PrimitiveValue::Strs(parts))) => {
                dcmnorm_encoding::text::SpecificCharacterSet::from_codes(parts).unwrap_or_default()
            }
            Some(Value::Primitive(PrimitiveValue::Str(s))) => {
                dcmnorm_encoding::text::SpecificCharacterSet::from_codes(&[s.as_str()])
                    .unwrap_or_default()
            }
            _ => dcmnorm_encoding::text::SpecificCharacterSet::default(),
        }
    }

    #[doc(hidden)]
    pub fn into_elements(self) -> Vec<InMemElement> {
        self.elements
    }

    /// Write this object as a bare data set (no Part 10 preamble/meta group) using the given
    /// transfer syntax. See [`Self::read_dataset_with_ts`] for why `to` is always boxed.
    pub fn write_dataset_with_ts<'w, W: Write + 'w>(
        &self,
        to: W,
        ts: &TransferSyntax,
    ) -> Result<(), WriteError> {
        self.check_value_lengths()?;
        let to: Box<dyn Write + 'w> = match ts.codec() {
            Codec::Dataset(Some(adapter)) => adapter.adapt_writer(Box::new(to)),
            _ => Box::new(to),
        };
        let mut writer =
            DataSetWriter::with_ts(to, ts).map_err(|source| WriteError::Dataset { source })?;
        for element in &self.elements {
            write_element_tokens(&mut writer, element)?;
        }
        Ok(())
    }

    /// The first sequence that is inside [`MAX_SEQUENCE_DEPTH`] others, which only an object that
    /// was built in memory can have: reading refuses it, and so does everything that writes.
    ///
    /// Such an object is dropped recursively all the same.
    pub fn sequence_too_deep(&self) -> Option<Tag> {
        fn find(object: &InMemDicomObject, depth: usize) -> Option<Tag> {
            object.elements.iter().find_map(|element| {
                let items = element.items()?;
                if depth == MAX_SEQUENCE_DEPTH {
                    return Some(element.tag());
                }
                items.iter().find_map(|item| find(item, depth + 1))
            })
        }
        find(self, 0)
    }

    /// Whether every value is short enough to be written, and no sequence is too deep for it.
    /// Writing fails at one that isn't; this tells before anything has been created or sent.
    pub fn check_value_lengths(&self) -> Result<(), WriteError> {
        if let Some(tag) = self.sequence_too_deep() {
            return Err(WriteError::Dataset {
                source: dcmnorm_parser::dataset::write::SequenceTooDeepSnafu { tag }.build(),
            });
        }
        self.check_lengths()
    }

    fn check_lengths(&self) -> Result<(), WriteError> {
        for element in &self.elements {
            match element.value() {
                Value::Primitive(value) => {
                    value_length(element.tag(), value.calculate_byte_len())?;
                }
                Value::Sequence(sequence) => {
                    for item in sequence.items() {
                        item.check_lengths()?;
                    }
                }
                Value::PixelSequence(pixels) => {
                    value_length(element.tag(), pixels.offset_table().len() * 4)?;
                    for fragment in pixels.fragments() {
                        value_length(element.tag(), fragment.len())?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Write this object as a bare data set, splitting top-level elements around `(7FE0,0010)`
    /// and invoking `write_pixel_data` at the exact tag-order position of `PixelData` (skipping
    /// any `PixelData` stored in `self`).
    pub fn write_dataset_with_ts_and_pixel_data<'w, W, E, F>(
        &self,
        to: W,
        ts: &TransferSyntax,
        write_pixel_data: F,
    ) -> Result<(), E>
    where
        W: Write + 'w,
        E: From<WriteError>,
        F: FnOnce(
            &mut DataSetWriter<
                Box<dyn Write + 'w>,
                dcmnorm_encoding::transfer_syntax::DynEncoder<'w, Box<dyn Write + 'w>>,
            >,
        ) -> Result<(), E>,
    {
        const PIXEL_DATA: Tag = Tag(0x7FE0, 0x0010);
        let to: Box<dyn Write + 'w> = match ts.codec() {
            Codec::Dataset(Some(adapter)) => adapter.adapt_writer(Box::new(to)),
            _ => Box::new(to),
        };
        let mut writer =
            DataSetWriter::with_ts(to, ts).map_err(|source| WriteError::Dataset { source })?;
        let mut write_pixel_data = Some(write_pixel_data);
        for element in &self.elements {
            let tag = element.tag();
            if tag == PIXEL_DATA {
                continue;
            }
            if tag > PIXEL_DATA {
                if let Some(write_pixels) = write_pixel_data.take() {
                    write_pixels(&mut writer)?;
                }
            }
            write_element_tokens(&mut writer, element)?;
        }
        if let Some(write_pixels) = write_pixel_data.take() {
            write_pixels(&mut writer)?;
        }
        writer
            .flush()
            .map_err(|source| WriteError::Dataset { source })?;
        Ok(())
    }

    /// Write all elements in this object into an already-constructed `DataSetWriter` (e.g.
    /// trailing elements after streaming `PixelData` in a single-pass wire receiver).
    pub fn write_elements_to_writer<'w, W: Write>(
        &self,
        writer: &mut DataSetWriter<W, dcmnorm_encoding::transfer_syntax::DynEncoder<'w, W>>,
    ) -> Result<(), WriteError> {
        for element in &self.elements {
            write_element_tokens(writer, element)?;
        }
        Ok(())
    }

    /// Read a bare data set from a forward-only stream up to (not including) top-level
    /// `(7FE0,0010) PixelData`'s value, returning all elements read so far and where the stream
    /// stopped. Because `DataSetReader` performs no read-ahead past the element header in hand,
    /// `source` is left positioned at byte 0 of `PixelData`'s value (or at the Basic Offset Table
    /// item header for encapsulated pixel data).
    ///
    /// Does not apply dataset-level codecs (deflate) — callers must check `ts.codec()` first.
    pub fn read_dataset_until_pixel_data<R: Read>(
        source: R,
        ts: &TransferSyntax,
    ) -> Result<(Self, PixelDataStreamStop), ReadError> {
        const PIXEL_DATA: Tag = Tag(0x7FE0, 0x0010);
        let mut reader = DataSetReader::new_with_ts(source, ts)
            .map_err(|source| ReadError::Dataset { source })?;
        let mut elements = Vec::new();
        let mut stop = PixelDataStreamStop::Absent;

        while let Some(token) = reader.next() {
            match token? {
                DataToken::ElementHeader(header) if header.tag == PIXEL_DATA => {
                    let Some(length) = header.len.get() else {
                        return Err(ReadError::UnexpectedToken {
                            context: "undefined-length non-encapsulated PixelData",
                        });
                    };
                    stop = PixelDataStreamStop::Native {
                        vr: header.vr,
                        length,
                    };
                    break;
                }
                DataToken::ElementHeader(header) => {
                    let value = expect_primitive_value(&mut reader)?;
                    elements.push(DataElement::new(header.tag, header.vr, value));
                }
                DataToken::SequenceStart { tag, len } => {
                    let mut items: C<InMemDicomObject> = C::new();
                    loop {
                        match next_required(&mut reader)? {
                            DataToken::ItemStart { .. } => {
                                items.push(build_dataset(&mut reader, true)?);
                            }
                            DataToken::SequenceEnd => break,
                            _ => {
                                return Err(ReadError::UnexpectedToken {
                                    context: "expected ItemStart or SequenceEnd in sequence",
                                })
                            }
                        }
                    }
                    elements.push(DataElement::new(
                        tag,
                        VR::SQ,
                        Value::Sequence(DataSetSequence::new(items, len)),
                    ));
                }
                DataToken::PixelSequenceStart => {
                    stop = PixelDataStreamStop::Encapsulated;
                    break;
                }
                _ => {
                    return Err(ReadError::UnexpectedToken {
                        context: "unexpected token at data set top level",
                    })
                }
            }
        }

        elements.sort_by_key(|e| e.tag());
        Ok((InMemDicomObject { elements }, stop))
    }
}

fn vr_for_action_value(value: &PrimitiveValue) -> VR {
    // Best-effort: attribute-op Set values built by dcmnorm's own pixel data codecs are always
    // numeric (Photometric Interpretation aside, which goes through SetStr) - default to the
    // VR that matches the value's own shape.
    use dcmnorm_core::value::PrimitiveValue as PV;
    match value {
        PV::U16(_) => VR::US,
        PV::I16(_) => VR::SS,
        PV::U32(_) => VR::UL,
        PV::I32(_) => VR::SL,
        PV::Strs(_) | PV::Str(_) => VR::CS,
        _ => VR::UN,
    }
}

/// A required element was not present in the object.
#[derive(Debug, Clone, Copy)]
pub struct MissingElementError {
    pub tag: Tag,
}

impl std::fmt::Display for MissingElementError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "element {:?} not found", self.tag)
    }
}

impl std::error::Error for MissingElementError {}

/// An [`AttributeOp`] could not be applied.
#[derive(Debug, Clone, Copy)]
pub enum ApplyOpError {
    /// A required element was not present in the object.
    MissingElement(MissingElementError),
    /// The operation's selector was not a single top-level tag - see
    /// [`InMemDicomObject::apply`]'s doc comment.
    UnsupportedSelector,
}

impl From<MissingElementError> for ApplyOpError {
    fn from(source: MissingElementError) -> Self {
        ApplyOpError::MissingElement(source)
    }
}

impl std::fmt::Display for ApplyOpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApplyOpError::MissingElement(source) => write!(f, "{source}"),
            ApplyOpError::UnsupportedSelector => {
                write!(
                    f,
                    "attribute operation selector is not a single top-level tag"
                )
            }
        }
    }
}

impl std::error::Error for ApplyOpError {}

/// Fold a `DataToken` stream into a tree of elements. `in_item` controls the stop condition:
/// `false` runs until the token stream is exhausted (top-level data set); `true` runs until a
/// matching `ItemEnd` token (a sequence item's nested data set), consuming that `ItemEnd`.
fn build_dataset(
    tokens: &mut impl Iterator<Item = Result<DataToken, dcmnorm_parser::dataset::read::Error>>,
    in_item: bool,
) -> Result<InMemDicomObject, ReadError> {
    let mut elements = Vec::new();

    loop {
        let Some(token) = tokens.next() else {
            if in_item {
                return Err(ReadError::UnexpectedToken {
                    context: "expected ItemEnd, got end of stream",
                });
            }
            break;
        };
        let token = token?;

        match token {
            DataToken::ItemEnd if in_item => break,

            DataToken::ElementHeader(header) => {
                let value = expect_primitive_value(tokens)?;
                elements.push(DataElement::new(header.tag, header.vr, value));
            }

            DataToken::SequenceStart { tag, len } => {
                let mut items: C<InMemDicomObject> = C::new();
                loop {
                    match next_required(tokens)? {
                        DataToken::ItemStart { .. } => {
                            items.push(build_dataset(tokens, true)?);
                        }
                        DataToken::SequenceEnd => break,
                        _ => {
                            return Err(ReadError::UnexpectedToken {
                                context: "expected ItemStart or SequenceEnd in sequence",
                            })
                        }
                    }
                }
                let value = Value::Sequence(DataSetSequence::new(items, len));
                elements.push(DataElement::new(tag, VR::SQ, value));
            }

            DataToken::PixelSequenceStart => {
                let value = read_pixel_sequence(tokens)?;
                elements.push(DataElement::new(Tag(0x7FE0, 0x0010), VR::OB, value));
            }

            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "unexpected token at data set top level",
                })
            }
        }
    }

    elements.sort_by_key(|e| e.tag());
    if in_item {
        // a sequence may hold tens of thousands of items (the per-frame functional groups of
        // a whole slide level): none keeps the spare capacity of the pushes that built it
        elements.shrink_to_fit();
    }
    Ok(InMemDicomObject { elements })
}

/// Like [`InMemDicomObject::read_dataset_with_ts`], but stops consuming the token stream as
/// soon as a top-level element's tag exceeds `stop_tag` - a fast path for partial/filtered
/// reads (`dcmnorm`'s `--filter` CLI flag) that don't need the rest of the data set. Doesn't
/// attempt early-stop *inside* nested sequences (real `--filter` usage targets top-level
/// tags), so a stop tag inside a sequence just falls back to reading that whole sequence.
///
/// Applies the same dataset-level codec as `read_dataset_with_ts`. Without it, a Deflated
/// Explicit VR Little Endian file's still-compressed bytes got decoded as element headers: the
/// first bogus "tag" was usually past `stop_tag`, so the read stopped "successfully" with an
/// empty data set - edge insert's `readTags` then saw no SOPInstanceUID ("Missing attribute:
/// T00080018") on every deflated DOC/SR a RamSoft PACS sent, and those studies never archived.
pub(crate) fn read_dataset_until<'r>(
    source: impl Read + 'r,
    ts: &TransferSyntax,
    stop_tag: Tag,
    options: DataSetReaderOptions,
) -> Result<InMemDicomObject, ReadError> {
    let source: Box<dyn Read + 'r> = match ts.codec() {
        Codec::Dataset(Some(adapter)) => adapter.adapt_reader(Box::new(source)),
        _ => Box::new(source),
    };
    let mut reader = DataSetReader::new_with_ts_options(source, ts, options)
        .map_err(|source| ReadError::Dataset { source })?;
    let mut elements = Vec::new();

    loop {
        let Some(token) = reader.next() else { break };
        let token = token?;
        match token {
            DataToken::ElementHeader(header) => {
                let tag = header.tag;
                if tag > stop_tag {
                    break;
                }
                let value = expect_primitive_value(&mut reader)?;
                elements.push(DataElement::new(tag, header.vr, value));
                if tag >= stop_tag {
                    break;
                }
            }
            DataToken::SequenceStart { tag, len } => {
                if tag > stop_tag {
                    break;
                }
                let mut items: C<InMemDicomObject> = C::new();
                loop {
                    match next_required(&mut reader)? {
                        DataToken::ItemStart { .. } => {
                            items.push(build_dataset(&mut reader, true)?)
                        }
                        DataToken::SequenceEnd => break,
                        _ => {
                            return Err(ReadError::UnexpectedToken {
                                context: "expected ItemStart or SequenceEnd in sequence",
                            })
                        }
                    }
                }
                elements.push(DataElement::new(
                    tag,
                    VR::SQ,
                    Value::Sequence(DataSetSequence::new(items, len)),
                ));
                if tag >= stop_tag {
                    break;
                }
            }
            DataToken::PixelSequenceStart => {
                if Tag(0x7FE0, 0x0010) > stop_tag {
                    break;
                }
                let value = read_pixel_sequence(&mut reader)?;
                elements.push(DataElement::new(Tag(0x7FE0, 0x0010), VR::OB, value));
                break;
            }
            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "unexpected token at data set top level",
                })
            }
        }
    }

    elements.sort_by_key(|e| e.tag());
    Ok(InMemDicomObject { elements })
}

/// Like [`read_dataset_until`], but stops right after reading a top-level native PixelData
/// element's *header*, leaving its value unread on `source` - see
/// `OpenFileOptions::open_file_until_pixel_data`. Returns `None` for the header when the data
/// set has no top-level native PixelData (absent, encapsulated, or an element past it was
/// reached first); the returned object is then incomplete and only useful as a signal to fall
/// back to a full read. The caller is responsible for not using this with a dataset-level codec
/// (deflate), whose byte positions don't correspond to the file's.
pub(crate) fn read_dataset_until_pixel_data_header<'r>(
    source: impl Read + 'r,
    ts: &TransferSyntax,
) -> Result<
    (
        InMemDicomObject,
        Option<dcmnorm_core::header::DataElementHeader>,
    ),
    ReadError,
> {
    const PIXEL_DATA: Tag = Tag(0x7FE0, 0x0010);
    let mut reader =
        DataSetReader::new_with_ts(source, ts).map_err(|source| ReadError::Dataset { source })?;
    let mut elements = Vec::new();
    let mut pixel_data_header = None;

    while let Some(token) = reader.next() {
        match token? {
            DataToken::ElementHeader(header) if header.tag == PIXEL_DATA => {
                pixel_data_header = Some(header);
                break;
            }
            DataToken::ElementHeader(header) if header.tag > PIXEL_DATA => break,
            DataToken::ElementHeader(header) => {
                let value = expect_primitive_value(&mut reader)?;
                elements.push(DataElement::new(header.tag, header.vr, value));
            }
            DataToken::SequenceStart { tag, len } => {
                let mut items: C<InMemDicomObject> = C::new();
                loop {
                    match next_required(&mut reader)? {
                        DataToken::ItemStart { .. } => {
                            items.push(build_dataset(&mut reader, true)?)
                        }
                        DataToken::SequenceEnd => break,
                        _ => {
                            return Err(ReadError::UnexpectedToken {
                                context: "expected ItemStart or SequenceEnd in sequence",
                            })
                        }
                    }
                }
                elements.push(DataElement::new(
                    tag,
                    VR::SQ,
                    Value::Sequence(DataSetSequence::new(items, len)),
                ));
                if tag > PIXEL_DATA {
                    break;
                }
            }
            DataToken::PixelSequenceStart => break,
            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "unexpected token at data set top level",
                })
            }
        }
    }

    elements.sort_by_key(|e| e.tag());
    Ok((InMemDicomObject { elements }, pixel_data_header))
}

/// Where a value that was skipped instead of read lives in the source file (absolute byte
/// offset of its first byte, and its length) - see [`DeferredValues`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeferredValueLocation {
    pub offset: u64,
    /// [`Self::UNDEFINED_LENGTH`] for a value whose end isn't known: encapsulated pixel data a
    /// read stopped at (`stop_at_pixel_data`) without walking its fragments.
    pub length: u64,
}

impl DeferredValueLocation {
    pub const UNDEFINED_LENGTH: u64 = u64::MAX;

    /// The value's length, or `None` for [`Self::UNDEFINED_LENGTH`].
    pub fn defined_length(&self) -> Option<u64> {
        (self.length != Self::UNDEFINED_LENGTH).then_some(self.length)
    }
}

/// The values a deferring read (`OpenFileOptions::open_file_deferring`) skipped rather than
/// loaded, mirroring the data set's shape: one entry per top-level tag that was either deferred
/// itself or is a sequence with deferred values somewhere inside its items.
///
/// A deferred element is still present in the object, with an empty placeholder value of the
/// same kind (an empty `U8` for a primitive value, an empty fragment sequence for encapsulated
/// pixel data) - so it is listed, filtered and removed like any other element, but its value
/// must be taken from here (e.g. as a DICOM JSON BulkDataURI), never from the object.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeferredValues {
    entries: std::collections::BTreeMap<Tag, DeferredEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum DeferredEntry {
    Value(DeferredValueLocation),
    /// One scope per item of the sequence, in item order.
    Items(Vec<DeferredValues>),
}

impl DeferredValues {
    /// The location of `tag`'s value at this level, if it was deferred.
    pub fn value(&self, tag: Tag) -> Option<DeferredValueLocation> {
        match self.entries.get(&tag) {
            Some(DeferredEntry::Value(location)) => Some(*location),
            _ => None,
        }
    }

    /// The deferred values inside item `index` of sequence `tag`, if it has any.
    pub fn item(&self, tag: Tag, index: usize) -> Option<&DeferredValues> {
        match self.entries.get(&tag) {
            Some(DeferredEntry::Items(items)) => items.get(index).filter(|item| !item.is_empty()),
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Record `tag`'s value at this level as deferred to `location` - for building the same
    /// description from another source of locations (e.g. a data set a caller already holds as
    /// references into its file), to write it with the deferred-aware JSON writer.
    pub fn insert_value(&mut self, tag: Tag, location: DeferredValueLocation) {
        self.entries.insert(tag, DeferredEntry::Value(location));
    }

    /// Record the per-item scopes of sequence `tag` (one per item, in item order; empty scopes
    /// for items with nothing deferred). Nothing is recorded when every scope is empty.
    pub fn insert_items(&mut self, tag: Tag, items: Vec<DeferredValues>) {
        if items.iter().any(|item| !item.is_empty()) {
            self.entries.insert(tag, DeferredEntry::Items(items));
        }
    }

    /// The end offset of the furthest deferred value, at any depth - lets a caller confirm the
    /// file really holds every deferred range (skipping by seeking can't detect truncation).
    pub fn max_end(&self) -> u64 {
        self.entries
            .values()
            .map(|entry| match entry {
                DeferredEntry::Value(location) => {
                    location.offset + location.defined_length().unwrap_or(0)
                }
                DeferredEntry::Items(items) => {
                    items.iter().map(DeferredValues::max_end).max().unwrap_or(0)
                }
            })
            .max()
            .unwrap_or(0)
    }
}

/// Like [`build_dataset`], but skips (seeks past) every primitive value `defer` accepts and,
/// when `defer_pixel_sequences` is set, every encapsulated pixel data value - recording where
/// each one was in [`DeferredValues`] instead. `base_offset` is the data set's offset in the
/// file, turning the reader's data-set-relative positions into absolute file offsets.
///
/// With `stop_at_pixel_data`, reading ends at the top-level PixelData header: its value is
/// recorded where it starts (with [`DeferredValueLocation::UNDEFINED_LENGTH`] for encapsulated
/// pixel data, whose end is only known by walking it) and nothing after it is read - the source
/// is never read past that header.
pub(crate) fn build_dataset_deferring<R: Read + std::io::Seek>(
    reader: &mut DataSetReader<dcmnorm_parser::stateful::decode::DynStatefulDecoder<R>>,
    in_item: bool,
    defer: &dyn Fn(&dcmnorm_core::header::DataElementHeader) -> bool,
    defer_pixel_sequences: bool,
    stop_at_pixel_data: bool,
    base_offset: u64,
) -> Result<(InMemDicomObject, DeferredValues), ReadError> {
    let mut elements = Vec::new();
    let mut deferred = DeferredValues::default();
    let to_location =
        |skipped: dcmnorm_parser::dataset::read::SkippedValue| DeferredValueLocation {
            offset: base_offset + skipped.position,
            length: skipped.length,
        };

    loop {
        let Some(token) = reader.next() else {
            if in_item {
                return Err(ReadError::UnexpectedToken {
                    context: "expected ItemEnd, got end of stream",
                });
            }
            break;
        };

        match token? {
            DataToken::ItemEnd if in_item => break,

            DataToken::ElementHeader(header)
                if stop_at_pixel_data && !in_item && header.tag == Tag(0x7FE0, 0x0010) =>
            {
                let location = DeferredValueLocation {
                    offset: base_offset + reader.source_position(),
                    length: header
                        .len
                        .get()
                        .map(u64::from)
                        .unwrap_or(DeferredValueLocation::UNDEFINED_LENGTH),
                };
                deferred
                    .entries
                    .insert(header.tag, DeferredEntry::Value(location));
                elements.push(DataElement::new(
                    header.tag,
                    header.vr,
                    PrimitiveValue::U8(C::new()),
                ));
                break;
            }

            DataToken::PixelSequenceStart if stop_at_pixel_data && !in_item => {
                let tag = Tag(0x7FE0, 0x0010);
                let location = DeferredValueLocation {
                    offset: base_offset + reader.source_position(),
                    length: DeferredValueLocation::UNDEFINED_LENGTH,
                };
                deferred.entries.insert(tag, DeferredEntry::Value(location));
                let placeholder =
                    PixelFragmentSequence::new(C::<u32>::new(), C::<InMemFragment>::new());
                elements.push(DataElement::new(
                    tag,
                    VR::OB,
                    Value::PixelSequence(placeholder),
                ));
                break;
            }

            DataToken::ElementHeader(header) if header.len.is_defined() && defer(&header) => {
                let skipped = reader.skip_value()?;
                deferred
                    .entries
                    .insert(header.tag, DeferredEntry::Value(to_location(skipped)));
                elements.push(DataElement::new(
                    header.tag,
                    header.vr,
                    PrimitiveValue::U8(C::new()),
                ));
            }

            DataToken::ElementHeader(header) => {
                let value = expect_primitive_value(reader)?;
                elements.push(DataElement::new(header.tag, header.vr, value));
            }

            DataToken::SequenceStart { tag, len } => {
                let mut items: C<InMemDicomObject> = C::new();
                let mut item_scopes = Vec::new();
                loop {
                    match next_required(reader)? {
                        DataToken::ItemStart { .. } => {
                            let (item, scope) = build_dataset_deferring(
                                reader,
                                true,
                                defer,
                                defer_pixel_sequences,
                                false,
                                base_offset,
                            )?;
                            items.push(item);
                            item_scopes.push(scope);
                        }
                        DataToken::SequenceEnd => break,
                        _ => {
                            return Err(ReadError::UnexpectedToken {
                                context: "expected ItemStart or SequenceEnd in sequence",
                            })
                        }
                    }
                }
                if item_scopes.iter().any(|scope| !scope.is_empty()) {
                    deferred
                        .entries
                        .insert(tag, DeferredEntry::Items(item_scopes));
                }
                let value = Value::Sequence(DataSetSequence::new(items, len));
                elements.push(DataElement::new(tag, VR::SQ, value));
            }

            DataToken::PixelSequenceStart if defer_pixel_sequences => {
                let skipped = reader.skip_pixel_sequence()?;
                let tag = Tag(0x7FE0, 0x0010);
                deferred
                    .entries
                    .insert(tag, DeferredEntry::Value(to_location(skipped)));
                let placeholder =
                    PixelFragmentSequence::new(C::<u32>::new(), C::<InMemFragment>::new());
                elements.push(DataElement::new(
                    tag,
                    VR::OB,
                    Value::PixelSequence(placeholder),
                ));
            }

            DataToken::PixelSequenceStart => {
                let value = read_pixel_sequence(reader)?;
                elements.push(DataElement::new(Tag(0x7FE0, 0x0010), VR::OB, value));
            }

            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "unexpected token at data set top level",
                })
            }
        }
    }

    elements.sort_by_key(|e| e.tag());
    Ok((InMemDicomObject { elements }, deferred))
}

/// Where [`InMemDicomObject::read_dataset_until_pixel_data`] stopped in a forward-only stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelDataStreamStop {
    /// End of stream reached with no top-level `(7FE0,0010) PixelData`.
    Absent,
    /// Stopped right after a defined-length native `(7FE0,0010)` element header.
    Native { vr: VR, length: u32 },
    /// Stopped right after an encapsulated `(7FE0,0010)` undefined-length header.
    Encapsulated,
}

/// Absolute file offset and byte length of one encapsulated pixel data fragment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FragmentLocation {
    pub offset: u64,
    pub length: u32,
}

/// Location of top-level `(7FE0,0010) PixelData` left on disk by
/// [`crate::OpenFileOptions::open_file_deferring_pixel_data`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeferredPixelData {
    Absent,
    Native {
        vr: VR,
        offset: u64,
        length: u32,
    },
    Encapsulated {
        offset_table: Vec<u32>,
        fragments: Vec<FragmentLocation>,
        end_offset: u64,
    },
}

impl DeferredPixelData {
    /// Furthest byte offset referenced in the source file (used to detect truncated files).
    pub fn max_end(&self) -> u64 {
        match self {
            Self::Absent => 0,
            Self::Native { offset, length, .. } => offset.saturating_add(u64::from(*length)),
            Self::Encapsulated {
                fragments,
                end_offset,
                ..
            } => fragments
                .iter()
                .map(|f| f.offset.saturating_add(u64::from(f.length)))
                .max()
                .unwrap_or(0)
                .max(*end_offset),
        }
    }
}

/// Read an entire data set while skipping ONLY top-level `(7FE0,0010) PixelData` (native or
/// encapsulated). Nested elements (such as `PixelData` inside `IconImageSequence`) and trailing
/// elements after `PixelData` are read normally.
pub(crate) fn build_dataset_deferring_pixel_data<R: Read + std::io::Seek>(
    reader: &mut DataSetReader<dcmnorm_parser::stateful::decode::DynStatefulDecoder<R>>,
    base_offset: u64,
) -> Result<(InMemDicomObject, DeferredPixelData), ReadError> {
    const PIXEL_DATA: Tag = Tag(0x7FE0, 0x0010);
    let mut elements = Vec::new();
    let mut pixel_data = DeferredPixelData::Absent;

    while let Some(token) = reader.next() {
        match token? {
            DataToken::ElementHeader(header)
                if header.tag == PIXEL_DATA && header.len.is_defined() =>
            {
                let skipped = reader.skip_value()?;
                let Ok(length) = u32::try_from(skipped.length) else {
                    return Err(ReadError::UnexpectedToken {
                        context: "native PixelData length exceeds u32::MAX",
                    });
                };
                pixel_data = DeferredPixelData::Native {
                    vr: header.vr,
                    offset: base_offset + skipped.position,
                    length,
                };
            }

            DataToken::ElementHeader(header) => {
                let value = expect_primitive_value(reader)?;
                elements.push(DataElement::new(header.tag, header.vr, value));
            }

            DataToken::SequenceStart { tag, len } => {
                let mut items: C<InMemDicomObject> = C::new();
                loop {
                    match next_required(reader)? {
                        DataToken::ItemStart { .. } => {
                            items.push(build_dataset(reader, true)?);
                        }
                        DataToken::SequenceEnd => break,
                        _ => {
                            return Err(ReadError::UnexpectedToken {
                                context: "expected ItemStart or SequenceEnd in sequence",
                            })
                        }
                    }
                }
                let value = Value::Sequence(DataSetSequence::new(items, len));
                elements.push(DataElement::new(tag, VR::SQ, value));
            }

            DataToken::PixelSequenceStart => {
                let skipped = reader.skip_pixel_sequence_indexed()?;
                let fragments = skipped
                    .fragments
                    .into_iter()
                    .map(|frag| FragmentLocation {
                        offset: base_offset + frag.position,
                        length: frag.length,
                    })
                    .collect();
                pixel_data = DeferredPixelData::Encapsulated {
                    offset_table: skipped.offset_table,
                    fragments,
                    end_offset: base_offset + skipped.end_position,
                };
            }

            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "unexpected token at data set top level",
                })
            }
        }
    }

    elements.sort_by_key(|e| e.tag());
    Ok((InMemDicomObject { elements }, pixel_data))
}

/// Read the token sequence following a `PixelSequenceStart` token (already consumed by the
/// caller). Per `dcmnorm_parser::dataset::read::DataSetReader`'s actual protocol (confirmed
/// against its own test fixtures): the offset table is itself framed as the *first item* -
/// `ItemStart { len }`, then `OffsetTable(vec)` only if `len > 0` (an empty offset table item
/// produces no `OffsetTable` token at all), then `ItemEnd` - followed by one
/// `ItemStart`/`ItemValue`/`ItemEnd` triple per fragment, terminated by `SequenceEnd`.
fn read_pixel_sequence(
    tokens: &mut impl Iterator<Item = Result<DataToken, dcmnorm_parser::dataset::read::Error>>,
) -> Result<Value<InMemDicomObject, InMemFragment>, ReadError> {
    let offset_table = match next_required(tokens)? {
        DataToken::ItemStart {
            len: dcmnorm_core::header::Length(0),
        } => {
            expect_item_end(tokens)?;
            Vec::new()
        }
        DataToken::ItemStart { .. } => match next_required(tokens)? {
            DataToken::OffsetTable(t) => {
                expect_item_end(tokens)?;
                t
            }
            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "expected OffsetTable in the first item of encapsulated pixel data",
                })
            }
        },
        _ => {
            return Err(ReadError::UnexpectedToken {
                context: "expected ItemStart for the offset table item",
            })
        }
    };

    let mut fragments: C<InMemFragment> = C::new();
    loop {
        match next_required(tokens)? {
            DataToken::ItemStart { .. } => {
                let bytes = match next_required(tokens)? {
                    DataToken::ItemValue(bytes) => bytes,
                    _ => {
                        return Err(ReadError::UnexpectedToken {
                            context: "expected ItemValue for pixel data fragment",
                        })
                    }
                };
                expect_item_end(tokens)?;
                fragments.push(bytes);
            }
            DataToken::SequenceEnd => break,
            _ => {
                return Err(ReadError::UnexpectedToken {
                    context: "expected ItemStart or SequenceEnd in pixel data sequence",
                })
            }
        }
    }

    Ok(Value::PixelSequence(PixelFragmentSequence::new(
        offset_table,
        fragments,
    )))
}

fn expect_item_end(
    tokens: &mut impl Iterator<Item = Result<DataToken, dcmnorm_parser::dataset::read::Error>>,
) -> Result<(), ReadError> {
    match next_required(tokens)? {
        DataToken::ItemEnd => Ok(()),
        _ => Err(ReadError::UnexpectedToken {
            context: "expected ItemEnd",
        }),
    }
}

fn next_required(
    tokens: &mut impl Iterator<Item = Result<DataToken, dcmnorm_parser::dataset::read::Error>>,
) -> Result<DataToken, ReadError> {
    tokens
        .next()
        .ok_or(ReadError::UnexpectedToken {
            context: "unexpected end of token stream",
        })?
        .map_err(ReadError::from)
}

fn expect_primitive_value(
    tokens: &mut impl Iterator<Item = Result<DataToken, dcmnorm_parser::dataset::read::Error>>,
) -> Result<PrimitiveValue, ReadError> {
    match next_required(tokens)? {
        DataToken::PrimitiveValue(v) => Ok(v),
        _ => Err(ReadError::UnexpectedToken {
            context: "expected PrimitiveValue after ElementHeader",
        }),
    }
}

/// Write one element (recursively, for sequences/pixel data) as its token sequence.
pub(crate) fn write_element_tokens<W: Write>(
    writer: &mut DataSetWriter<W, dcmnorm_encoding::transfer_syntax::DynEncoder<'_, W>>,
    element: &InMemElement,
) -> Result<(), WriteError> {
    match element.value() {
        Value::Primitive(pv) => {
            let header = dcmnorm_core::header::DataElementHeader::new(
                element.tag(),
                element.vr(),
                dcmnorm_core::header::Length::defined({
                    let len = value_length(element.tag(), pv.calculate_byte_len())?;
                    len + (len % 2)
                }),
            );
            writer
                .write_primitive_element(header, pv)
                .map_err(|source| WriteError::Dataset { source })?;
        }
        Value::Sequence(seq) => {
            writer
                .write(DataToken::SequenceStart {
                    tag: element.tag(),
                    len: seq.length(),
                })
                .map_err(|source| WriteError::Dataset { source })?;
            for item in seq.items() {
                writer
                    .write(DataToken::ItemStart {
                        len: dcmnorm_core::header::Length::UNDEFINED,
                    })
                    .map_err(|source| WriteError::Dataset { source })?;
                for item_element in item.iter() {
                    write_element_tokens(writer, item_element)?;
                }
                writer
                    .write(DataToken::ItemEnd)
                    .map_err(|source| WriteError::Dataset { source })?;
            }
            writer
                .write(DataToken::SequenceEnd)
                .map_err(|source| WriteError::Dataset { source })?;
        }
        Value::PixelSequence(pix) => {
            writer
                .write(DataToken::PixelSequenceStart)
                .map_err(|source| WriteError::Dataset { source })?;
            // The offset table is itself framed as the first item, matching the protocol
            // DataSetReader expects on read-back (see read_pixel_sequence's doc comment) - the
            // writer does not wrap DataToken::OffsetTable in an item on its own.
            let offset_table = pix.offset_table();
            writer
                .write(DataToken::ItemStart {
                    len: dcmnorm_core::header::Length::defined(value_length(
                        element.tag(),
                        offset_table.len() * 4,
                    )?),
                })
                .map_err(|source| WriteError::Dataset { source })?;
            if !offset_table.is_empty() {
                writer
                    .write(DataToken::OffsetTable(offset_table.to_vec()))
                    .map_err(|source| WriteError::Dataset { source })?;
            }
            writer
                .write(DataToken::ItemEnd)
                .map_err(|source| WriteError::Dataset { source })?;
            for fragment in pix.fragments() {
                writer
                    .write(DataToken::ItemStart {
                        len: dcmnorm_core::header::Length::defined(value_length(
                            element.tag(),
                            fragment.len(),
                        )?),
                    })
                    .map_err(|source| WriteError::Dataset { source })?;
                writer
                    .write_item_value(fragment)
                    .map_err(|source| WriteError::Dataset { source })?;
                writer
                    .write(DataToken::ItemEnd)
                    .map_err(|source| WriteError::Dataset { source })?;
            }
            writer
                .write(DataToken::SequenceEnd)
                .map_err(|source| WriteError::Dataset { source })?;
        }
    }
    Ok(())
}

/// The largest length that an element or fragment can have: 32 bits, even, and 0xFFFF_FFFF is taken
/// for "undefined".
const MAX_VALUE_LENGTH: u64 = 0xFFFF_FFFE;

#[cfg(test)]
thread_local! {
    /// Lowered by the test of the check, which would need 4 GiB otherwise.
    static VALUE_LENGTH_LIMIT: std::cell::Cell<u64> = const { std::cell::Cell::new(MAX_VALUE_LENGTH) };
}

/// `bytes` as the length of a value of `tag`, or an error if it has none. Cut down to 32 bits it
/// would make a file that reads as something else.
fn value_length(tag: Tag, bytes: usize) -> Result<u32, WriteError> {
    #[cfg(not(test))]
    let limit = MAX_VALUE_LENGTH;
    #[cfg(test)]
    let limit = VALUE_LENGTH_LIMIT.get();

    if bytes as u64 + (bytes as u64 % 2) <= limit {
        return Ok(bytes as u32);
    }
    Err(WriteError::Io {
        source: std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "{tag} has {bytes} bytes in one piece, and DICOM allows less than 4 GiB; for \
                 uncompressed pixel data, use a compressed transfer syntax"
            ),
        ),
        context: "checking the length of a value",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;
    use dcmnorm_transcode::TransferSyntaxRegistry;

    /// Nothing may write a length that is cut to 32 bits. The limit is lowered here, so that no test
    /// needs 4 GiB.
    #[test]
    fn values_that_no_length_can_describe_are_not_written() {
        use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
        const PIXEL_DATA: Tag = Tag(0x7FE0, 0x0010);
        const SEQUENCE: Tag = Tag(0x0088, 0x0200);
        let ts = TransferSyntaxRegistry
            .get(dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();
        let native = |len: usize| {
            InMemDicomObject::from_element_iter([DataElement::new(
                PIXEL_DATA,
                VR::OB,
                PrimitiveValue::from(vec![1u8; len]),
            )])
        };
        let nested = InMemDicomObject::from_element_iter([DataElement::new(
            SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![native(1001)]),
        )]);
        let fragment = InMemDicomObject::from_element_iter([DataElement::new(
            PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::new(), vec![vec![1u8; 1001]]),
        )]);
        let offsets = InMemDicomObject::from_element_iter([DataElement::new(
            PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(vec![0; 251], vec![vec![1u8; 2]]),
        )]);

        VALUE_LENGTH_LIMIT.set(1000);
        native(1000)
            .write_dataset_with_ts(Vec::new(), ts)
            .expect("within the limit");
        // An odd length is padded, so 999 is the last odd one.
        for object in [native(1001), native(1002), nested, fragment, offsets] {
            let mut out = Vec::new();
            let message = object
                .write_dataset_with_ts(&mut out, ts)
                .unwrap_err()
                .to_string();
            assert!(message.contains("4 GiB"), "{message}");
            assert!(out.is_empty(), "nothing is written");

            let meta = crate::FileMetaTableBuilder::new()
                .transfer_syntax(ts.uid())
                .media_storage_sop_class_uid("1.2")
                .media_storage_sop_instance_uid("1.2.3");
            let file = object.with_meta(meta).unwrap();
            assert!(file.write_all(&mut out).is_err() && out.is_empty());
            let path = std::env::temp_dir().join(format!(
                "dcmnorm-too-long-{}-{:?}.dcm",
                std::process::id(),
                std::thread::current().id()
            ));
            assert!(file.write_to_file(&path).is_err());
            assert!(!path.exists(), "no empty file is left behind");
        }
        VALUE_LENGTH_LIMIT.set(MAX_VALUE_LENGTH);
    }

    /// Documents the actual, precise boundary of a real, currently-live constraint (not a bug
    /// to fix here - see below): the default character set codec used when no
    /// SpecificCharacterSet (0008,0005) is declared is `DefaultCharacterSetCodec`, which despite
    /// its "ISO_IR 6" name actually encodes as ISO-8859-1/Latin-1 (a strict superset of 7-bit
    /// ASCII), not strict 7-bit ASCII - inherited unchanged from the mechanically-ported
    /// `dcmnorm-encoding` (see its README; this crate's write orchestration was deliberately
    /// left behavior-preserving in Phase 4 of the dicom-rs removal plan). So Western-European
    /// accented text (French/German/Spanish names, etc.) already writes successfully without
    /// any declared charset - only text with characters *outside* Latin-1 (CJK, Cyrillic, Greek,
    /// emoji, ...) still fails. `dcmnorm`'s `scp.rs` unconditionally injects
    /// `SpecificCharacterSet=ISO_IR 192` (UTF-8) before writing synthesized datasets precisely
    /// to cover that remaining gap, since C-FIND results can carry PHI in any script. Making the
    /// writer natively permissive for the full Unicode range (removing the need for that
    /// workaround entirely) is a deliberate, not-yet-done follow-up: doing it safely for every
    /// caller - including the DIMSE streaming paths, which write directly into a
    /// caller-supplied sink rather than a buffer this crate could retry into - needs a
    /// buffering strategy that doesn't regress memory usage for large pixel-data payloads, not
    /// a change to make incidentally.
    #[test]
    fn default_charset_covers_latin1_but_not_wider_unicode() {
        let ts = TransferSyntaxRegistry
            .get(dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();

        // Latin-1-representable accented text: succeeds even with no declared charset.
        let latin1_object = InMemDicomObject::from_element_iter([DataElement::new(
            Tag(0x0010, 0x0010),
            VR::PN,
            PrimitiveValue::from("M\u{fc}ller^J\u{f6}rg".to_owned()), // "Müller^Jörg"
        )]);
        let mut buf = Vec::new();
        latin1_object
            .write_dataset_with_ts(&mut buf, ts)
            .expect("Latin-1-representable text should write even without a declared charset");

        // Text outside Latin-1 (CJK): fails with no declared charset...
        let cjk_object = InMemDicomObject::from_element_iter([DataElement::new(
            Tag(0x0010, 0x0010),
            VR::PN,
            PrimitiveValue::from("\u{5f20}^\u{4f1f}".to_owned()), // "张^伟"
        )]);
        let mut buf2 = Vec::new();
        assert!(
            cjk_object.write_dataset_with_ts(&mut buf2, ts).is_err(),
            "expected non-Latin-1 text to fail to encode without a declared charset - if this \
             now succeeds, the default codec's behavior changed and scp.rs's \
             SpecificCharacterSet injection workaround may no longer be necessary"
        );

        // ...but succeeds once a UTF-8 charset is declared, matching scp.rs's workaround.
        let cjk_with_charset = InMemDicomObject::from_element_iter([
            DataElement::new(
                Tag(0x0008, 0x0005),
                VR::CS,
                PrimitiveValue::from("ISO_IR 192".to_owned()),
            ),
            DataElement::new(
                Tag(0x0010, 0x0010),
                VR::PN,
                PrimitiveValue::from("\u{5f20}^\u{4f1f}".to_owned()),
            ),
        ]);
        let mut buf3 = Vec::new();
        cjk_with_charset
            .write_dataset_with_ts(&mut buf3, ts)
            .expect("declared SpecificCharacterSet=ISO_IR 192 should make CJK text writable");
    }

    /// `apply()` only implements single-step, top-level tag selectors (dcmnorm's own codec
    /// adapters never build anything else). Before this was hardened, a nested-sequence
    /// selector silently did nothing instead of erroring - this proves the fix: such a selector
    /// now returns `ApplyOpError::UnsupportedSelector`, and (per the trait's "no changes on
    /// error" contract) leaves the object untouched.
    #[test]
    fn apply_rejects_nested_selector_instead_of_silently_no_opping() {
        use dcmnorm_core::ops::{AttributeAction, AttributeSelector, AttributeSelectorStep};

        let sequence_tag = Tag(0x0008, 0x1140); // Referenced Image Sequence
        let inner_tag = Tag(0x0008, 0x1150); // Referenced SOP Class UID

        let mut object = InMemDicomObject::from_element_iter([]);
        let selector = AttributeSelector::new([
            AttributeSelectorStep::Tag(sequence_tag), // auto-reinterpreted as Nested{item: 0}
            AttributeSelectorStep::Tag(inner_tag),
        ])
        .expect("well-formed two-step selector");
        let op = AttributeOp::new(
            selector,
            AttributeAction::SetStr("1.2.840.10008.5.1.4.1.1.7".into()),
        );

        let result = object.apply(op);
        assert!(
            matches!(result, Err(ApplyOpError::UnsupportedSelector)),
            "expected UnsupportedSelector, got {result:?}"
        );
        assert!(object.is_empty(), "object must be left untouched on error");
    }

    fn fixture_path(name: &str) -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("test")
            .join("files")
            .join(name)
    }

    fn open_fixture(name: &str) -> crate::file::DefaultDicomObject {
        crate::file::DefaultDicomObject::open_file(fixture_path(name))
            .unwrap_or_else(|e| panic!("{name} should open: {e}"))
    }

    // The deflate-wiring regression test lives in the top-level `dcmnorm` crate's test suite
    // (src/dicom_io), not here: this crate's own Cargo.toml depends on dcmnorm-transcode with
    // `default-features = false` and no explicit `deflate` feature, so `FlateAdapter` isn't even
    // compiled in when this crate is tested standalone - only `dcmnorm`'s own build (which does
    // request the `deflate` feature) actually exercises the fix.

    /// dcmnorm-core has its own fork-specific fix for nonstandard `xs`/`ox` ambiguous-VR
    /// shorthand bytes (see `dcmnorm-core/src/header.rs`); this exercises that same code path
    /// end-to-end against a real file that actually contains one, rather than only a synthetic
    /// byte pattern.
    #[test]
    fn nonstandard_vr_shorthand_file_parses_without_desyncing() {
        let object = open_fixture("bad_vr.dcm");
        assert!(!object.is_empty());
    }

    #[test]
    fn vr_un_element_parses_without_error() {
        let object = open_fixture("vr_un.dcm");
        assert!(!object.is_empty());
    }

    #[test]
    fn nested_private_sequence_parses_without_error() {
        let object = open_fixture("nested_private_sq.dcm");
        assert!(!object.is_empty());
    }

    #[test]
    fn private_sequence_parses_without_error() {
        let object = open_fixture("private_sq.dcm");
        assert!(!object.is_empty());
    }

    #[test]
    fn empty_specific_character_set_parses_without_error() {
        let object = open_fixture("empty_charset.dcm");
        assert!(!object.is_empty());
    }

    /// A malformed/unusual sequence structure must not desync or panic the parser - dcmnorm's
    /// tolerant parser accepts this particular file rather than erroring, which is itself worth
    /// pinning down (a future change that makes this start erroring, or panicking, should have
    /// to touch this assertion deliberately).
    #[test]
    fn malformed_sequence_file_parses_tolerantly() {
        let object = open_fixture("bad_sequence.dcm");
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::MODALITY)
                .and_then(|e| e.to_str().ok())
                .as_deref(),
            Some("CT")
        );
    }

    #[test]
    fn missing_transfer_syntax_uid_is_a_clean_error_not_a_panic() {
        let result =
            crate::file::DefaultDicomObject::open_file(fixture_path("meta_missing_tsyntax.dcm"));
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    #[test]
    fn missing_meta_group_length_is_a_clean_error_not_a_panic() {
        let result =
            crate::file::DefaultDicomObject::open_file(fixture_path("nometa_group_length.dcm"));
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    #[test]
    fn truncated_pixel_data_is_a_clean_error_not_a_panic() {
        let result = crate::file::DefaultDicomObject::open_file(fixture_path("mr_truncated.dcm"));
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    #[test]
    fn truncated_rtplan_is_a_clean_error_not_a_panic() {
        let result =
            crate::file::DefaultDicomObject::open_file(fixture_path("rtplan_truncated.dcm"));
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    #[test]
    fn odd_length_pixel_data_parses_with_correct_dimensions() {
        let object = open_fixture("sc_odd_length.dcm");
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::ROWS)
                .and_then(|e| e.uint16().ok()),
            Some(3)
        );
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::COLUMNS)
                .and_then(|e| e.uint16().ok()),
            Some(3)
        );
    }

    #[test]
    fn odd_length_jpeg_pixel_data_parses_correctly() {
        let object = open_fixture("sc_odd_length_jpeg.dcm");
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::ROWS)
                .and_then(|e| e.uint16().ok()),
            Some(3)
        );
    }

    /// Deeply nested sequences (RT Structure Set's ROI Contour -> Contour Sequence -> Contour
    /// Data, several levels deep) are a good generic-parser stress test distinct from the
    /// mostly-flat CT/MR/US fixtures the rest of this suite uses. This particular fixture is
    /// itself a bare Implicit VR LE data set (no 128-byte preamble/"DICM" magic), so it's read
    /// via `read_dataset_with_ts` rather than `open_file`.
    #[test]
    fn rtstruct_with_deeply_nested_sequences_parses_without_error() {
        let ts = dcmnorm_transcode::TransferSyntaxRegistry
            .get(dcmnorm_dictionary::uids::IMPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();
        let bytes = std::fs::read(fixture_path("rtstruct.dcm")).unwrap();
        let object = InMemDicomObject::read_dataset_with_ts(std::io::Cursor::new(bytes), ts)
            .expect("rtstruct.dcm should parse as a bare Implicit VR LE data set");
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::MODALITY)
                .and_then(|e| e.to_str().ok())
                .as_deref(),
            Some("RTSTRUCT")
        );
    }

    #[test]
    fn rtdose_object_parses_without_error() {
        let object = open_fixture("rtdose.dcm");
        assert_eq!(
            object
                .get(dcmnorm_dictionary::tags::MODALITY)
                .and_then(|e| e.to_str().ok())
                .as_deref(),
            Some("RTDOSE")
        );
    }

    /// Matches the upstream `dicom-rs` test this fork deliberately didn't port (see
    /// `dcmnorm-transcode/README.md`'s "What was left out") - fragment count, offset table, and
    /// the JPEG2000 codestream's own SOC (0xFF4F)/EOC (0xFFD9) marker bytes at the fragment's
    /// boundaries, now checked against a real (if tiny) local fixture instead of a network-
    /// fetched one.
    #[test]
    fn jpeg2000_pixel_sequence_has_the_expected_fragment_and_offset_table_shape() {
        let object = open_fixture("jpeg2000_tiny.dcm");
        let element = object
            .element(dcmnorm_dictionary::tags::PIXEL_DATA)
            .unwrap();
        match element.value() {
            Value::PixelSequence(seq) => {
                assert_eq!(seq.offset_table().len(), 0);
                assert_eq!(seq.fragments().len(), 1);
                let fragment = &seq.fragments()[0];
                assert_eq!(
                    fragment[0..2],
                    [0xFF, 0x4F],
                    "fragment should start with the JPEG2000 SOC marker"
                );
                assert_eq!(
                    fragment[fragment.len() - 2..],
                    [0xFF, 0xD9],
                    "fragment should end with the JPEG2000 EOC marker"
                );
            }
            other => panic!("expected a pixel sequence, got {other:?}"),
        }
    }

    #[test]
    fn read_until_stops_before_reading_pixel_data_after_stop_tag() {
        use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;

        // Build a sparse dataset: (0008,0018) SOPInstanceUID immediately followed by a
        // (7FE0,0010) PixelData header declaring 100 MiB of payload, with ZERO payload bytes
        // present. `read_until(Tag(0x0008, 0x0019))` must stop at the header without trying to
        // read or allocate the 100 MiB PixelData value.
        let ts = dcmnorm_transcode::TransferSyntaxRegistry
            .get(dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();
        let mut raw = Vec::new();
        let mut head = InMemDicomObject::new_empty();
        head.put(DataElement::new(
            dcmnorm_dictionary::tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.3.4.5".to_owned()),
        ));
        head.write_dataset_with_ts(&mut raw, ts).unwrap();
        // Append Explicit VR LE header for (7FE0,0010) OB with declared length = 100 MiB, no bytes.
        raw.extend_from_slice(&0x7FE0u16.to_le_bytes());
        raw.extend_from_slice(&0x0010u16.to_le_bytes());
        raw.extend_from_slice(b"OB");
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&(100u32 * 1024 * 1024).to_le_bytes());

        let parsed = read_dataset_until(
            std::io::Cursor::new(raw),
            ts,
            Tag(0x0008, 0x0019),
            DataSetReaderOptions::default(),
        )
        .expect("read_until must stop at PixelData header without reading its value");
        assert_eq!(
            parsed
                .element(dcmnorm_dictionary::tags::SOP_INSTANCE_UID)
                .unwrap()
                .to_str()
                .unwrap(),
            "1.2.3.4.5"
        );
        assert!(parsed
            .element(dcmnorm_dictionary::tags::PIXEL_DATA)
            .is_err());
    }
}
