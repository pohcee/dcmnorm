//! What has to leave a file along with the pixels that a redaction covers.

use std::borrow::Cow;
use std::ops::Range;

use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry, VirtualVr};
use dcmnorm_core::header::Header;
use dcmnorm_core::value::{PrimitiveValue, Value, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{DataElement, Tag, VR};
use dcmnorm_dictionary::{tags, StandardDataDictionary};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject, InMemElement};

use super::common::keyword_for_tag;
use super::render::{check_number_of_frames, clamped_box, BoundingBox, BoxLength};
use super::types::RenderError;
use super::wsi;

const WARNINGS: usize = 5;

const FLOAT_PIXELS: [Tag; 2] = [tags::FLOAT_PIXEL_DATA, tags::DOUBLE_FLOAT_PIXEL_DATA];

/// Removes every element that still shows the pixels of this image after they are painted over, or
/// may hold them: the icon image, wherever it is; its pixel data in float form, which has the same
/// Rows and Columns; its former pixel data; and the padding after the data set.
pub(super) fn remove_copies_of_the_pixels(object: &mut InMemDicomObject) {
    for tag in FLOAT_PIXELS {
        remove_all(object, tag);
    }
    let mut unreadable = Vec::new();
    clean(object, false, &mut unreadable);
    // A damaged file may have millions of them.
    for tag in unreadable.iter().take(WARNINGS) {
        eprintln!(
            "warning: {} is removed as a whole: it seems to hold an icon image or former pixel \
             data, but it can't be read",
            keyword_for_tag(*tag)
        );
    }
    if unreadable.len() > WARNINGS {
        let more = unreadable.len() - WARNINGS;
        eprintln!("warning: {more} more elements are removed for the same reason");
    }
}

/// Whether an element goes. `former`: it is in an item with values the image used to have.
fn goes(tag: Tag, former: bool) -> bool {
    tag == tags::ICON_IMAGE_SEQUENCE
        || tag == tags::DATA_SET_TRAILING_PADDING
        || former && (tag == tags::PIXEL_DATA || FLOAT_PIXELS.contains(&tag))
}

/// Whether the items of a sequence hold former values of the image itself (PS3.3 C.12.1.1.9).
fn holds_former_values(tag: Tag) -> bool {
    tag == tags::MODIFIED_ATTRIBUTES_SEQUENCE
        || tag == tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE
}

fn clean(object: &mut InMemDicomObject, former: bool, unreadable: &mut Vec<Tag>) {
    let mut gone: Vec<Tag> = Vec::new();
    for element in object.iter_mut() {
        let tag = element.tag();
        if goes(tag, former) {
            gone.push(tag);
        } else if let Some(items) = element.items_mut() {
            if tag == tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE {
                let before = items.len();
                items.retain(|item| !is_former_value_that_goes(item));
                if items.is_empty() && before > 0 {
                    gone.push(tag);
                }
            }
            for item in items.iter_mut() {
                clean(item, holds_former_values(tag), unreadable);
            }
        } else if element.vr() == VR::UN || tag == tags::NONCONFORMING_DATA_ELEMENT_VALUE {
            let cleaned = match element.to_bytes() {
                Ok(value) => match clean_unknown_value(&value, tag, 0, unreadable) {
                    Some(cleaned) if cleaned == value => None,
                    cleaned => Some(cleaned.map(Cow::into_owned)),
                },
                Err(_) => None,
            };
            match cleaned {
                None => {}
                Some(Some(cleaned)) => {
                    *element = DataElement::new(tag, element.vr(), PrimitiveValue::from(cleaned));
                }
                Some(None) => {
                    unreadable.push(tag);
                    gone.push(tag);
                }
            }
        }
    }
    for tag in gone {
        remove_all(object, tag);
    }
}

/// An item of the Nonconforming Modified Attributes Sequence has the former value as bytes, and
/// says in other elements what it is the value of.
fn is_former_value_that_goes(item: &InMemDicomObject) -> bool {
    let names = |tag| match item.get(tag).map(InMemElement::value) {
        Some(Value::Primitive(PrimitiveValue::Tags(tags))) => tags.to_vec(),
        _ => Vec::new(),
    };
    names(tags::SELECTOR_ATTRIBUTE)
        .into_iter()
        .chain(names(tags::SELECTOR_SEQUENCE_POINTER))
        .any(|tag| goes(tag, true))
}

/// Also an element that a faulty file holds twice.
fn remove_all(object: &mut InMemDicomObject, tag: Tag) {
    while object.remove_element(tag) {}
}

/// The redaction boxes for each frame of an image.
pub(super) enum FrameBoxes {
    /// Every frame is an image of its own, and the boxes lie on each.
    Same(Vec<BoundingBox>),
    /// The frames are tiles of one image, and the boxes lie on that: for each frame, the parts of
    /// them that lie on it, in pixels of the frame.
    Tiles(Vec<Vec<BoundingBox>>),
}

impl FrameBoxes {
    /// Refuses an image without pixel data for all its frames, and a tiled image if the place of a
    /// tile isn't known, as boxes would miss then.
    pub(super) fn of(
        object: &DefaultDicomObject,
        boxes: &[BoundingBox],
    ) -> Result<Self, RenderError> {
        if boxes.is_empty() {
            return Ok(Self::Same(Vec::new()));
        }
        check_number_of_frames(object)?;
        Self::placed(object, boxes)
    }

    /// [`Self::of`] from the header alone: that there are pixels for all frames is for the caller
    /// to check.
    pub(super) fn placed(
        object: &DefaultDicomObject,
        boxes: &[BoundingBox],
    ) -> Result<Self, RenderError> {
        let Some(wsi::TilePlaces {
            matrix,
            tile,
            places,
        }) = wsi::tile_places(object)?
        else {
            return Ok(Self::Same(boxes.to_vec()));
        };
        warn_of_boxes_beside(boxes, matrix.0, matrix.1);
        let boxes: Vec<[i64; 4]> = boxes
            .iter()
            .map(|bbox| clamped_box(bbox, matrix.0, matrix.1))
            .filter(|(x_start, x_end, y_start, y_end)| x_start < x_end && y_start < y_end)
            .map(|(x_start, x_end, y_start, y_end)| {
                // What fills up the tiles at the end of the matrix often repeats its last pixels.
                let with_filling = |end: u32, size: u32| match end == size {
                    true => i64::MAX,
                    false => i64::from(end),
                };
                [
                    i64::from(x_start),
                    with_filling(x_end, matrix.0),
                    i64::from(y_start),
                    with_filling(y_end, matrix.1),
                ]
            })
            .collect();
        let on_tile = |(left, top): (i64, i64)| {
            let part = |start: i64, end: i64, first: i64, size: u32| {
                let start = start.saturating_sub(first).clamp(0, i64::from(size));
                let end = end.saturating_sub(first).clamp(0, i64::from(size));
                (start as i32, (end - start).max(0) as u32)
            };
            boxes
                .iter()
                .map(|[x_start, x_end, y_start, y_end]| {
                    let (x, width) = part(*x_start, *x_end, left, tile.0);
                    let (y, height) = part(*y_start, *y_end, top, tile.1);
                    (x, y, width, height)
                })
                .filter(|(_, _, width, height)| *width > 0 && *height > 0)
                .map(|(x, y, width, height)| BoundingBox {
                    x,
                    y,
                    width: BoxLength::Pixels(width),
                    height: BoxLength::Pixels(height),
                })
                .collect()
        };
        Ok(Self::Tiles(places.into_iter().map(on_tile).collect()))
    }

    /// The boxes of a frame, in pixels of the frame.
    pub(super) fn on(&self, frame: usize) -> Result<&[BoundingBox], RenderError> {
        match self {
            Self::Same(boxes) => Ok(boxes),
            Self::Tiles(tiles) => {
                tiles
                    .get(frame)
                    .map(Vec::as_slice)
                    .ok_or(RenderError::InvalidFrameIndex {
                        requested: frame,
                        number_of_frames: tiles.len(),
                    })
            }
        }
    }

    /// The boxes of the frames that a frame of an overlay lies on, or of all if that isn't known.
    fn under_overlay(&self, frame: Option<usize>) -> Vec<&BoundingBox> {
        match self {
            Self::Same(boxes) => boxes.iter().collect(),
            Self::Tiles(tiles) => match frame.and_then(|frame| tiles.get(frame)) {
                Some(boxes) => boxes.iter().collect(),
                None => tiles.iter().flatten().collect(),
            },
        }
    }
}

/// A box beside the image is a mistake that nothing else shows.
pub(super) fn warn_of_boxes_beside(boxes: &[BoundingBox], width: u32, height: u32) {
    for bbox in boxes {
        let (x_start, x_end, y_start, y_end) = clamped_box(bbox, width, height);
        if x_start >= x_end || y_start >= y_end {
            let length = |length: &BoxLength| match length {
                BoxLength::Pixels(pixels) => pixels.to_string(),
                BoxLength::Percent(percent) => format!("{percent}%"),
            };
            eprintln!(
                "warning: the redaction box {},{},{},{} covers no pixel of the image of {width}x{height}",
                bbox.x,
                bbox.y,
                length(&bbox.width),
                length(&bbox.height)
            );
        }
    }
}

/// Clears the bits of every overlay that lie in a box on the image of `size` (columns, rows), in
/// all frames. Overlays inside the pixel data need none of this: the paint covers their bits.
pub(super) fn clear_overlays(object: &mut InMemDicomObject, boxes: &FrameBoxes, size: (u16, u16)) {
    // Standard overlays end at 601E, but the dictionary names repeat up to 60FF.
    for group in (0x6000..=0x60FF).step_by(2) {
        let data_tag = Tag(group, 0x3000);
        let Some(element) = object.get(data_tag) else {
            continue;
        };
        let cleared = element
            .to_bytes()
            .map_err(|_| "its data can't be read")
            .and_then(|data| clear_overlay(object, group, data.into_owned(), boxes, size));
        match cleared {
            Ok(data) => {
                let vr = element.vr();
                // Words, so that they are swapped for a Big Endian file.
                let value = if vr == VR::OW && data.len().is_multiple_of(2) {
                    let words = data.chunks_exact(2);
                    let words = words.map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
                    PrimitiveValue::U16(words.collect())
                } else {
                    PrimitiveValue::from(data)
                };
                object.put(DataElement::new(data_tag, vr, value));
            }
            Err(reason) => eprintln!(
                "warning: the overlay in group {group:04X} is written as it is, also where it lies \
                 in a redaction box: {reason}"
            ),
        }
    }
}

fn clear_overlay(
    object: &InMemDicomObject,
    group: u16,
    mut data: Vec<u8>,
    boxes: &FrameBoxes,
    (width, height): (u16, u16),
) -> Result<Vec<u8>, &'static str> {
    let number = |element| object.get(Tag(group, element))?.uint16().ok();
    let rows = number(0x0010).ok_or("it has no number of rows")?;
    let columns = number(0x0011).ok_or("it has no number of columns")?;
    let frames = match object.get(Tag(group, 0x0015)) {
        Some(frames) => frames
            .to_int::<u32>()
            .map_err(|_| "its number of frames can't be read")?
            .max(1) as usize,
        None => 1,
    };
    // The row and column of the image that the first bit lies on, counted from 1.
    let origin = match object.get(Tag(group, 0x0050)) {
        Some(origin) => origin.to_multi_int::<i32>().ok(),
        None => None,
    };
    let Some(&[first_row, first_column]) = origin.as_deref() else {
        return Err("it has no origin");
    };
    let pixels = usize::from(rows) * usize::from(columns);
    if pixels.saturating_mul(frames).div_ceil(8) > data.len() {
        return Err("its data is too short");
    }
    // Frames that each start in a new byte fit as well: which it is can't be told for sure.
    let whole_bytes = pixels.next_multiple_of(8);
    let mut strides = vec![pixels];
    if frames > 1 && whole_bytes != pixels && data.len() >= (whole_bytes / 8).saturating_mul(frames)
    {
        strides.push(whole_bytes);
        eprintln!(
            "warning: the frames of the overlay in group {group:04X} may follow each other without \
             a gap or each start in a new byte; what a box covers is cleared for both"
        );
    }
    // An overlay of one frame lies on all frames of the image.
    let first_frame = match object.get(Tag(group, 0x0051)) {
        Some(first) => first
            .to_int::<usize>()
            .ok()
            .and_then(|at| at.checked_sub(1)),
        None => Some(0),
    };
    let starts = (0..frames).flat_map(|at| strides.iter().map(move |stride| (at, at * stride)));
    let all_boxes = starts.flat_map(|(at, start)| {
        let frame = first_frame.filter(|_| frames > 1).map(|first| first + at);
        let boxes = boxes.under_overlay(frame);
        boxes.into_iter().map(move |bbox| (start, bbox))
    });
    for (start, bbox) in all_boxes {
        let (x_start, x_end, y_start, y_end) =
            clamped_box(bbox, u32::from(width), u32::from(height));
        // The rows and columns of the overlay that the box covers.
        let covered = |start: u32, end: u32, first: i32, count: u16| {
            let on_overlay = |at: u32| {
                let at = i64::from(at) - (i64::from(first) - 1);
                at.clamp(0, i64::from(count)) as usize
            };
            on_overlay(start)..on_overlay(end)
        };
        for row in covered(y_start, y_end, first_row, rows) {
            for column in covered(x_start, x_end, first_column, columns) {
                let bit = start + row * usize::from(columns) + column;
                data[bit / 8] &= !(1 << (bit % 8));
            }
        }
    }
    Ok(data)
}

/// How many bits further the next frame of an overlay begins. Frames follow each other without a
/// gap (PS3.5 8.1.2), but some software starts each in a new byte, and then there is more data.
pub(super) fn overlay_frame_bits(data_length: usize, pixels: usize, frames: usize) -> usize {
    let whole_bytes = pixels.next_multiple_of(8);
    let packed = pixels.saturating_mul(frames).div_ceil(8);
    if frames > 1
        && data_length > packed.next_multiple_of(2)
        && data_length >= (whole_bytes / 8).saturating_mul(frames)
    {
        whole_bytes
    } else {
        pixels
    }
}

const ITEM: Tag = Tag(0xFFFE, 0xE000);
const ITEM_END: Tag = Tag(0xFFFE, 0xE00D);
const SEQUENCE_END: Tag = Tag(0xFFFE, 0xE0DD);
const UNDEFINED: u32 = u32::MAX;

/// The value of `tag`, whose VR is unknown, without what goes, or `None` if it has to go as a whole:
/// it seems to hold an icon image or former pixel data, but can't be read.
///
/// A sequence whose VR the writer did not know is such a value, and its elements are in Implicit
/// VR Little Endian then (PS3.5 6.2.2). Nothing but the lengths around a removed element changes,
/// and any other value is returned as it is. `unreadable` gets the elements further inside that
/// went as a whole.
fn clean_unknown_value<'a>(
    value: &'a [u8],
    tag: Tag,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Cow<'a, [u8]>> {
    if tag != tags::NONCONFORMING_DATA_ELEMENT_VALUE && is_known_as_no_sequence(tag) {
        return Some(Cow::Borrowed(value));
    }
    if value.starts_with(&tag_bytes(ITEM)[0]) {
        let known = unreadable.len();
        let mut rest = value;
        if let Some(cleaned) = clean_items(&mut rest, false, tag, depth, unreadable) {
            return Some(Cow::Owned(cleaned));
        }
        unreadable.truncate(known);
    }
    (!seems_to_hold_copies(value, tag)).then_some(Cow::Borrowed(value))
}

fn is_known_as_no_sequence(tag: Tag) -> bool {
    StandardDataDictionary
        .by_tag(tag)
        .is_some_and(|entry| !matches!(entry.vr(), VirtualVr::Exact(VR::SQ | VR::UN)))
}

/// A tag in Little and in Big Endian.
fn tag_bytes(tag: Tag) -> [[u8; 4]; 2] {
    let (group, element) = (tag.group(), tag.element());
    [
        [group.to_le_bytes(), element.to_le_bytes()],
        [group.to_be_bytes(), element.to_be_bytes()],
    ]
    .map(|[group, element]| [group[0], group[1], element[0], element[1]])
}

/// Whether the bytes of a value that can't be read have the tag of an icon image with an item
/// after it, in any encoding. The tag alone is in many other data by chance. Where former values
/// of the image are kept, in all of the value or in a sequence inside it, the tag of pixel data is
/// enough.
fn seems_to_hold_copies(value: &[u8], tag: Tag) -> bool {
    let former = |tag| tag == tags::ORIGINAL_ATTRIBUTES_SEQUENCE || holds_former_values(tag);
    if former(tag) && names_pixel_data(value) {
        return true;
    }
    let icons = tag_bytes(tags::ICON_IMAGE_SEQUENCE);
    let formers = [
        tags::ORIGINAL_ATTRIBUTES_SEQUENCE,
        tags::MODIFIED_ATTRIBUTES_SEQUENCE,
        tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE,
    ]
    .map(tag_bytes);
    // Sequences of former values lie inside each other: none is searched twice.
    let mut searched = 0;
    value.windows(4).enumerate().any(|(at, bytes)| {
        [false, true].into_iter().any(|big| {
            let order = usize::from(big);
            if bytes == icons[order] {
                return sequence_at(value, at, big).is_some();
            }
            if at < searched || !formers.iter().any(|tag| bytes == tag[order]) {
                return false;
            }
            let Some(range) = sequence_at(value, at, big) else {
                return false;
            };
            searched = range.end;
            names_pixel_data(&value[range])
        })
    })
}

fn names_pixel_data(value: &[u8]) -> bool {
    let [float, double] = FLOAT_PIXELS;
    let names = [tags::PIXEL_DATA, float, double].map(tag_bytes);
    let mut bytes = value.windows(4);
    bytes.any(|bytes| names.as_flattened().iter().any(|name| bytes == name))
}

/// Where the items of the sequence lie whose tag is at `at`, or `None` if no item comes after it.
fn sequence_at(value: &[u8], at: usize, big: bool) -> Option<Range<usize>> {
    let order = usize::from(big);
    let (item, end) = (tag_bytes(ITEM)[order], tag_bytes(SEQUENCE_END)[order]);
    // After the length, or after the VR and the length.
    let start = [at + 8, at + 12]
        .into_iter()
        .find(|start| value.get(*start..start + 4) == Some(&item))?;
    let length: [u8; 4] = value[start - 4..start].try_into().ok()?;
    let length = match big {
        true => u32::from_be_bytes(length),
        false => u32::from_le_bytes(length),
    };
    if length != UNDEFINED {
        let end = start.saturating_add(length as usize).min(value.len());
        return Some(start..end);
    }
    // Every sequence of undefined length inside it has a delimiter too.
    let mut open = 1;
    for (at, bytes) in value[start..].windows(8).enumerate() {
        let (first, last) = bytes.split_at(4);
        if first == UNDEFINED.to_le_bytes() && (last == item || last == end) {
            open += 1;
        } else if first == end && last == [0; 4] {
            open -= 1;
            if open == 0 {
                return Some(start..start + at);
            }
        }
    }
    Some(start..value.len())
}

/// The items of the sequence `holder` up to its end: the end of `input`, or a delimiter if it is `open`.
fn clean_items(
    input: &mut &[u8],
    open: bool,
    holder: Tag,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Vec<u8>> {
    if depth > MAX_SEQUENCE_DEPTH {
        return None;
    }
    let former = holds_former_values(holder);
    let is_value_that_goes = |item: &[u8]| {
        holder == tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE && names_what_goes(item)
    };
    let mut out = Vec::new();
    while open || !input.is_empty() {
        match take_header(input)? {
            (ITEM, UNDEFINED) => {
                let item = clean_elements(input, true, former, depth, unreadable)?;
                if !is_value_that_goes(&item) {
                    put_header(&mut out, ITEM, UNDEFINED);
                    out.extend(item);
                    put_header(&mut out, ITEM_END, 0);
                }
            }
            (ITEM, length) => {
                let mut item = take(input, length)?;
                let item = clean_elements(&mut item, false, former, depth, unreadable)?;
                if !is_value_that_goes(&item) {
                    put_header(&mut out, ITEM, item.len() as u32);
                    out.extend(item);
                }
            }
            (SEQUENCE_END, 0) if open || input.is_empty() => {
                put_header(&mut out, SEQUENCE_END, 0);
                return Some(out);
            }
            _ => return None,
        }
    }
    Some(out)
}

/// The elements of an item. The delimiter of an `open` one is taken, but not returned.
fn clean_elements(
    input: &mut &[u8],
    open: bool,
    former: bool,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    while open || !input.is_empty() {
        let (tag, length) = take_header(input)?;
        if (tag, length) == (ITEM_END, 0) && open {
            return Some(out);
        }
        if tag.group() == ITEM.group() {
            return None;
        }
        if length == UNDEFINED {
            let value = if tag == tags::PIXEL_DATA {
                take_fragments(input)?
            } else {
                clean_items(input, true, tag, depth + 1, unreadable)?
            };
            if !goes(tag, former) {
                put_header(&mut out, tag, UNDEFINED);
                out.extend(value);
            }
            continue;
        }
        let value = take(input, length)?;
        if goes(tag, former) {
            continue;
        }
        match clean_unknown_value(value, tag, depth + 1, unreadable) {
            Some(value) => {
                put_header(&mut out, tag, value.len() as u32);
                out.extend_from_slice(&value);
            }
            None => unreadable.push(tag),
        }
    }
    Some(out)
}

/// [`is_former_value_that_goes`] for the elements of an item that have been read before.
fn names_what_goes(mut item: &[u8]) -> bool {
    while let Some((tag, length)) = take_header(&mut item) {
        let Some(value) = take(&mut item, length) else {
            // A sequence of undefined length: what names the value comes before it.
            return false;
        };
        if tag == tags::SELECTOR_ATTRIBUTE || tag == tags::SELECTOR_SEQUENCE_POINTER {
            let number = |pair: &[u8]| u16::from_le_bytes([pair[0], pair[1]]);
            let mut named = value.chunks_exact(4);
            if named.any(|name| goes(Tag(number(&name[..2]), number(&name[2..])), true)) {
                return true;
            }
        }
    }
    false
}

/// The fragments of compressed pixel data, with the delimiter after them.
fn take_fragments(input: &mut &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let (tag, length) = take_header(input)?;
        put_header(&mut out, tag, length);
        match (tag, length) {
            (SEQUENCE_END, 0) => return Some(out),
            (ITEM, length) if length != UNDEFINED => out.extend_from_slice(take(input, length)?),
            _ => return None,
        }
    }
}

fn take<'a>(input: &mut &'a [u8], length: u32) -> Option<&'a [u8]> {
    let (taken, rest) = input.split_at_checked(length as usize)?;
    *input = rest;
    Some(taken)
}

fn take_header(input: &mut &[u8]) -> Option<(Tag, u32)> {
    let header = take(input, 8)?;
    let number = |at: usize| u16::from_le_bytes([header[at], header[at + 1]]);
    let length = u32::from(number(4)) | u32::from(number(6)) << 16;
    Some((Tag(number(0), number(2)), length))
}

fn put_header(out: &mut Vec<u8>, tag: Tag, length: u32) {
    out.extend_from_slice(&tag.group().to_le_bytes());
    out.extend_from_slice(&tag.element().to_le_bytes());
    out.extend_from_slice(&length.to_le_bytes());
}
