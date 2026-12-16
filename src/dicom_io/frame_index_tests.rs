//! `index_frames` over synthetic Part 10 sources: native multi-frame, encapsulated with an
//! Extended Offset Table, a Basic Offset Table (right and wrong), or neither (the fragment scan),
//! truncated sources, bounded windowed reads, and per-frame rescale values.

use std::io::{Cursor, Read, Seek, SeekFrom};

use super::frame_index::{index_frames, FrameIndex, FrameIndexMethod, IndexFramesOptions};
use super::test_support::{
    encapsulated_part10, encapsulated_part10_ts, native_part10, native_part10_ts,
    write_synthetic_enhanced, BotMode, SyntheticStack,
};

fn index(bytes: &[u8], options: &IndexFramesOptions) -> FrameIndex {
    index_frames(&mut Cursor::new(bytes), options).unwrap()
}

fn index_default(bytes: &[u8]) -> FrameIndex {
    index(bytes, &IndexFramesOptions::default())
}

/// A JPEG-like fragment: SOI-led when `first`, `00`-led otherwise.
fn fragment(first: bool, len: usize, seed: u8) -> Vec<u8> {
    let mut value = vec![seed; len];
    if first {
        value[0] = 0xFF;
        value[1] = 0xD8;
    } else {
        value[0] = 0x00;
    }
    value
}

/// `frames` JPEG-like frames of `per_frame` fragments each (lengths vary per frame).
fn jpeg_frames(frames: usize, per_frame: usize) -> Vec<Vec<Vec<u8>>> {
    (0..frames)
        .map(|f| {
            (0..per_frame)
                .map(|k| fragment(k == 0, 20 + 6 * f + 2 * k, f as u8 + 1))
                .collect()
        })
        .collect()
}

fn assert_item_led(bytes: &[u8], spans: &[(u64, u64)]) {
    for &(offset, _) in spans {
        let offset = offset as usize;
        assert_eq!(&bytes[offset..offset + 4], &[0xFE, 0xFF, 0x00, 0xE0]);
    }
}

fn item_count(bytes: &[u8], (offset, length): (u64, u64)) -> usize {
    let mut pos = offset as usize;
    let end = (offset + length) as usize;
    let mut count = 0;
    while pos < end {
        assert_eq!(&bytes[pos..pos + 4], &[0xFE, 0xFF, 0x00, 0xE0]);
        let len = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        pos += 8 + len;
        count += 1;
    }
    assert_eq!(pos, end);
    count
}

#[test]
fn native_multiframe_spans() {
    let bytes = native_part10(20, 24, 16, 3);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Native));
    let vo = index.value_offset;
    assert_eq!(
        index.spans,
        Some(vec![(vo, 960), (vo + 960, 960), (vo + 1920, 960)])
    );
    assert!(index.complete);
    assert_eq!(index.fragments, 0);
    assert_eq!(index.unsupported, None);
    let pixel = index.pixel.unwrap();
    assert_eq!(
        (pixel.rows, pixel.columns, pixel.number_of_frames),
        (20, 24, 3)
    );
    assert!(!pixel.encapsulated);
}

#[test]
fn header_is_source_prefix() {
    for bytes in [
        native_part10(20, 24, 16, 3),
        encapsulated_part10(&jpeg_frames(3, 1), BotMode::Correct, false),
    ] {
        let index = index_default(&bytes);
        let pdo = index.pixel_data_offset.unwrap() as usize;
        assert_eq!(index.header, &bytes[..pdo]);
        assert_eq!(&bytes[pdo..pdo + 4], &[0xE0, 0x7F, 0x10, 0x00]);
    }
}

fn check_encapsulated_spans(bytes: &[u8], index: &FrameIndex, frames: usize) {
    let spans = index.spans.as_ref().unwrap();
    assert_eq!(spans.len(), frames);
    assert_item_led(bytes, spans);
    let bot_item = 8 + u32::from_le_bytes(
        bytes[index.value_offset as usize + 4..index.value_offset as usize + 8]
            .try_into()
            .unwrap(),
    ) as u64;
    let total: u64 = spans.iter().map(|span| span.1).sum();
    assert_eq!(total + bot_item, index.value_length - 8);
    assert!(index.complete);
    assert_eq!(index.unsupported, None);
}

#[test]
fn eot_spans() {
    let bytes = encapsulated_part10(&jpeg_frames(3, 1), BotMode::Empty, true);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Eot));
    check_encapsulated_spans(&bytes, &index, 3);
    assert!(index.pixel.unwrap().encapsulated);
}

#[test]
fn bot_spans() {
    let bytes = encapsulated_part10(&jpeg_frames(3, 1), BotMode::Correct, false);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Bot));
    check_encapsulated_spans(&bytes, &index, 3);
}

#[test]
fn eot_multi_fragment_spans() {
    let frames = jpeg_frames(3, 2);
    let eot_bytes = encapsulated_part10(&frames, BotMode::Empty, true);
    let eot = index_default(&eot_bytes);
    assert_eq!(eot.method, Some(FrameIndexMethod::Eot));
    check_encapsulated_spans(&eot_bytes, &eot, 3);
    for &span in eot.spans.as_ref().unwrap() {
        assert_eq!(item_count(&eot_bytes, span), 2);
    }

    let bot_bytes = encapsulated_part10(&frames, BotMode::Correct, false);
    let bot = index_default(&bot_bytes);
    assert_eq!(bot.method, Some(FrameIndexMethod::Bot));
    // Same frames, same layout after the EOT's 2 x (12 + 24) bytes: compare relative spans.
    let relative = |index: &FrameIndex| -> Vec<(u64, u64)> {
        index
            .spans
            .as_ref()
            .unwrap()
            .iter()
            .map(|&(offset, length)| (offset - index.value_offset, length))
            .collect()
    };
    // The BOT item holds 12 bytes of offsets, the EOT file's BOT is empty.
    let shifted: Vec<(u64, u64)> = relative(&eot)
        .into_iter()
        .map(|(offset, length)| (offset + 12, length))
        .collect();
    assert_eq!(shifted, relative(&bot));
}

#[test]
fn scan_one_fragment_per_frame() {
    let bytes = encapsulated_part10(&jpeg_frames(3, 1), BotMode::Empty, false);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.fragments, 3);
    check_encapsulated_spans(&bytes, &index, 3);
}

#[test]
fn scan_groups_by_soi() {
    let bytes = encapsulated_part10(&jpeg_frames(3, 2), BotMode::Empty, false);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.fragments, 6);
    check_encapsulated_spans(&bytes, &index, 3);
    for &span in index.spans.as_ref().unwrap() {
        assert_eq!(item_count(&bytes, span), 2);
    }
}

#[test]
fn ambiguous_fragments() {
    let plain = |len| fragment(false, len, 7);
    let frames = vec![
        vec![plain(20), plain(22)],
        vec![plain(24), plain(26)],
        vec![plain(28)],
    ];
    let bytes = encapsulated_part10(&frames, BotMode::Empty, false);
    let index = index_default(&bytes);
    assert_eq!(index.fragments, 5);
    assert_eq!(index.spans, None);
    assert_eq!(index.unsupported, Some("fragments_ambiguous"));
}

#[test]
fn wrong_bot_falls_back_to_scan() {
    let frames = jpeg_frames(3, 1);
    let correct = index_default(&encapsulated_part10(&frames, BotMode::Correct, false));
    let shifted = index_default(&encapsulated_part10(&frames, BotMode::Shifted(2), false));
    assert_eq!(shifted.method, Some(FrameIndexMethod::Scan));
    assert_eq!(shifted.spans, correct.spans);
}

#[test]
fn use_offset_tables_false_scans() {
    let options = IndexFramesOptions {
        use_offset_tables: false,
        ..IndexFramesOptions::default()
    };
    for bytes in [
        encapsulated_part10(&jpeg_frames(3, 1), BotMode::Correct, false),
        encapsulated_part10(&jpeg_frames(3, 1), BotMode::Empty, true),
    ] {
        let index = index(&bytes, &options);
        assert_eq!(index.method, Some(FrameIndexMethod::Scan));
        check_encapsulated_spans(&bytes, &index, 3);
    }
}

#[test]
fn truncated_is_incomplete() {
    for (bot, eot) in [
        (BotMode::Correct, false),
        (BotMode::Empty, true),
        (BotMode::Empty, false),
    ] {
        let bytes = encapsulated_part10(&jpeg_frames(3, 1), bot, eot);
        let full = index_default(&bytes);
        let last = *full.spans.as_ref().unwrap().last().unwrap();

        let into_last = &bytes[..(last.0 + 8 + 10) as usize];
        let index = index_default(into_last);
        assert!(!index.complete, "{bot:?} {eot}: cut into the last fragment");

        let before_delimiter = &bytes[..bytes.len() - 8];
        let index = index_default(before_delimiter);
        assert!(!index.complete, "{bot:?} {eot}: cut before the delimiter");
    }
    let bytes = native_part10(20, 24, 16, 3);
    let index = index_default(&bytes[..bytes.len() - 10]);
    assert!(!index.complete);
}

/// Counts reads, with the position each one starts at.
struct CountingSource<R> {
    inner: R,
    reads: Vec<u64>,
}

impl<R: Read + Seek> Read for CountingSource<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let position = self.inner.stream_position()?;
        self.reads.push(position);
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CountingSource<R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

#[test]
fn window_reads_are_bounded() {
    let frames: Vec<Vec<Vec<u8>>> = (0..2000)
        .map(|f| vec![fragment(true, 100, (f % 200) as u8)])
        .collect();
    let bytes = encapsulated_part10(&frames, BotMode::Empty, false);
    let mut source = CountingSource {
        inner: Cursor::new(&bytes),
        reads: Vec::new(),
    };
    let options = IndexFramesOptions {
        window: 64 * 1024,
        ..IndexFramesOptions::default()
    };
    let index = index_frames(&mut source, &options).unwrap();
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.fragments, 2000);
    assert_eq!(index.spans.as_ref().unwrap().len(), 2000);
    assert!(index.complete);
    let pdo = index.pixel_data_offset.unwrap();
    let after_header = source.reads.iter().filter(|&&pos| pos >= pdo).count();
    let bound = (bytes.len() as u64).div_ceil(65536) as usize + 4;
    assert!(
        after_header <= bound,
        "{after_header} reads after the header, bound {bound}"
    );
}

#[test]
fn per_frame_values() {
    let stack = SyntheticStack {
        rows: 4,
        cols: 5,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
        pixel_spacing: [1.0, 1.0],
        positions: (0..3).map(|k| [0.0, 0.0, k as f64]).collect(),
        modality: "CT",
        frame_of_reference_uid: "1.2.3.4".to_owned(),
        study_instance_uid: "1.2.3.5".to_owned(),
        series_instance_uid: "1.2.3.6".to_owned(),
    };
    let path = write_synthetic_enhanced(&stack, &[0, 1, 2], |_| 0.0);
    let mut file = std::fs::File::open(&path).unwrap();
    let index = index_frames(&mut file, &IndexFramesOptions::default()).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).ok();

    assert_eq!(index.method, Some(FrameIndexMethod::Native));
    let values = index.values.unwrap();
    assert_eq!(values.slope, vec![1.0, 1.125, 1.25]);
    assert_eq!(values.intercept, vec![0.0, -50.0, -100.0]);
    assert_eq!(values.window_center.len(), 3);
    assert_eq!(values.window_width.len(), 3);
    assert!(values.window_center.iter().all(|v| v.is_nan()));
    assert!(values.window_width.iter().all(|v| v.is_nan()));
    assert!(!values.invert);
}

#[test]
fn bitpacked_has_no_spans() {
    let bytes = native_part10(8, 8, 1, 3);
    let index = index_default(&bytes);
    assert_eq!(index.spans, None);
    assert_eq!(index.unsupported, Some("bitpacked"));
    assert!(index.pixel.is_some());
}

#[test]
fn no_pixel_data_and_no_meta() {
    let bytes = native_part10(8, 8, 16, 1);
    let index = index_default(&bytes);
    let pdo = index.pixel_data_offset.unwrap() as usize;
    let header_only = &bytes[..pdo];
    let index = index_default(header_only);
    assert!(index.pixel.is_none());
    assert_eq!(index.pixel_data_offset, None);
    assert_eq!(index.unsupported, Some("no_pixel_data"));

    assert!(index_frames(
        &mut Cursor::new(&bytes[132..]),
        &IndexFramesOptions::default()
    )
    .is_err());
}

// ---- Fix round 1: hostile counts, scan memory, defined-length values, transfer syntaxes ----

/// `bytes` with its header (everything before Pixel Data) re-written after `edit`.
fn with_header(
    bytes: &[u8],
    edit: impl FnOnce(&mut dcmnorm_object::DefaultDicomObject),
) -> Vec<u8> {
    let pdo = index_default(bytes).pixel_data_offset.unwrap() as usize;
    let mut object = dcmnorm_object::OpenFileOptions::new()
        .read_preamble(dcmnorm_object::ReadPreamble::Always)
        .from_reader(&bytes[..pdo])
        .unwrap();
    edit(&mut object);
    let mut out = Vec::new();
    object.write_all(&mut out).unwrap();
    out.extend_from_slice(&bytes[pdo..]);
    out
}

fn put_us(object: &mut dcmnorm_object::DefaultDicomObject, tag: dcmnorm_core::Tag, value: u16) {
    object.put(dcmnorm_core::DataElement::new(
        tag,
        dcmnorm_core::VR::US,
        dcmnorm_core::PrimitiveValue::U16(vec![value].into()),
    ));
}

fn set_number_of_frames(object: &mut dcmnorm_object::DefaultDicomObject, frames: &str) {
    object.put(dcmnorm_core::DataElement::new(
        dcmnorm_dictionary::tags::NUMBER_OF_FRAMES,
        dcmnorm_core::VR::IS,
        dcmnorm_core::PrimitiveValue::Strs(vec![frames.to_owned()].into()),
    ));
}

/// The dedicated, matchable error for a NumberOfFrames no source could hold.
fn assert_invalid_data(result: Result<FrameIndex, super::types::ReadError>) {
    match result {
        Err(error @ super::types::ReadError::ImpossibleNumberOfFrames { .. }) => {
            assert!(
                error.to_string().starts_with("impossible NumberOfFrames: "),
                "{error}"
            )
        }
        other => panic!("expected ImpossibleNumberOfFrames, got {other:?}"),
    }
}

#[test]
fn huge_number_of_frames_is_an_error() {
    for bytes in [
        native_part10(20, 24, 16, 3),
        encapsulated_part10(&jpeg_frames(3, 1), BotMode::Correct, false),
        encapsulated_part10(&jpeg_frames(3, 1), BotMode::Empty, false),
    ] {
        let hostile = with_header(&bytes, |object| set_number_of_frames(object, "4000000000"));
        assert_invalid_data(index_frames(
            &mut Cursor::new(&hostile),
            &IndexFramesOptions::default(),
        ));
    }
}

/// A 1x1 8-bit native object declaring `frames` frames and a Pixel Data length that holds
/// them, cut off right after the Pixel Data element header (nothing is read from the value).
fn declared_native(frames: u64) -> Vec<u8> {
    let bytes = native_part10(1, 1, 8, 1);
    let bytes = with_header(&bytes, |object| {
        set_number_of_frames(object, &frames.to_string())
    });
    // Pixel Data is the last element: a 12-byte header and a 2-byte (padded) value.
    let pdo = bytes.len() - 12 - 2;
    let mut bytes = bytes[..pdo + 12].to_vec();
    let length = u32::try_from(frames + frames % 2).unwrap();
    bytes[pdo + 8..pdo + 12].copy_from_slice(&length.to_le_bytes());
    bytes
}

#[test]
fn frame_count_ceiling() {
    let max = super::frame_index::MAX_FRAMES as u64;
    assert!(max >= 25_000 * 64, "admits large WSI levels and tomo");
    // The value could hold one more frame than the ceiling: the ceiling alone rejects it.
    assert_invalid_data(index_frames(
        &mut Cursor::new(declared_native(max + 1)),
        &IndexFramesOptions::default(),
    ));
    let index = index_default(&declared_native(30_000));
    assert_eq!(index.spans.unwrap().len(), 30_000);
    assert!(!index.complete);
}

#[test]
fn hostile_rows_columns_is_an_error() {
    let bytes = native_part10(20, 24, 16, 3);
    // 65535^2 x 16 bits x 3 frames: far past the value.
    let big = with_header(&bytes, |object| {
        put_us(object, dcmnorm_dictionary::tags::ROWS, 65535);
        put_us(object, dcmnorm_dictionary::tags::COLUMNS, 65535);
    });
    assert_invalid_data(index_frames(
        &mut Cursor::new(&big),
        &IndexFramesOptions::default(),
    ));
    // 65535^4 bits per frame fits u64; x 3 frames overflows it.
    let overflow = with_header(&bytes, |object| {
        for tag in [
            dcmnorm_dictionary::tags::ROWS,
            dcmnorm_dictionary::tags::COLUMNS,
            dcmnorm_dictionary::tags::SAMPLES_PER_PIXEL,
            dcmnorm_dictionary::tags::BITS_ALLOCATED,
        ] {
            put_us(object, tag, 65535);
        }
    });
    assert_invalid_data(index_frames(
        &mut Cursor::new(&overflow),
        &IndexFramesOptions::default(),
    ));
}

#[test]
fn scan_caps_stored_fragments() {
    // 70,000 fragments for 3 frames: past max(3 x 64, 65536). Each frame's first fragment is
    // SOI-led, so without the cap the marker grouping would find exactly 3 frames.
    let soi = vec![0xFF, 0xD8];
    let mut first = vec![soi.clone()];
    first.extend(std::iter::repeat_n(Vec::new(), 69_997));
    let frames = vec![first, vec![soi.clone()], vec![soi]];
    let bytes = encapsulated_part10(&frames, BotMode::Empty, false);
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.fragments, 70_000);
    assert!(index.complete);
    assert_eq!(index.spans, None);
    assert_eq!(index.unsupported, Some("fragments_ambiguous"));
}

/// `bytes` (from `encapsulated_part10`) with a defined-length Pixel Data value (no delimiter)
/// followed by a Data Set Trailing Padding element; returns the bytes and the value length.
fn defined_length_encapsulated(bytes: &[u8]) -> (Vec<u8>, u64) {
    let pdo = index_default(bytes).pixel_data_offset.unwrap() as usize;
    let value = &bytes[pdo + 12..bytes.len() - 8];
    let mut out = bytes[..pdo + 8].to_vec();
    out.extend_from_slice(&(value.len() as u32).to_le_bytes());
    out.extend_from_slice(value);
    out.extend_from_slice(&[0xFC, 0xFF, 0xFC, 0xFF, b'O', b'B', 0, 0, 16, 0, 0, 0]);
    out.extend_from_slice(&[0u8; 16]);
    (out, value.len() as u64)
}

#[test]
fn defined_length_encapsulated_stops_at_value_end() {
    let frames = jpeg_frames(3, 2);
    for (bot, use_offset_tables, method) in [
        (BotMode::Correct, true, FrameIndexMethod::Bot),
        (BotMode::Correct, false, FrameIndexMethod::Scan),
        (BotMode::Empty, true, FrameIndexMethod::Scan),
    ] {
        let original = encapsulated_part10(&frames, bot, false);
        let expected = index_default(&original).spans.unwrap();
        let (bytes, value_length) = defined_length_encapsulated(&original);
        let options = IndexFramesOptions {
            use_offset_tables,
            ..IndexFramesOptions::default()
        };
        let index = index(&bytes, &options);
        assert_eq!(index.method, Some(method), "{bot:?} {use_offset_tables}");
        assert!(index.complete, "{bot:?} {use_offset_tables}");
        assert_eq!(index.value_length, value_length);
        assert_eq!(index.spans, Some(expected));
        if method == FrameIndexMethod::Scan {
            assert_eq!(index.fragments, 6);
        }
    }
}

#[test]
fn implicit_vr_native() {
    let bytes = super::test_support::native_part10_ts(
        dcmnorm_dictionary::uids::IMPLICIT_VR_LITTLE_ENDIAN,
        20,
        24,
        16,
        3,
    );
    let index = index_default(&bytes);
    let pdo = index.pixel_data_offset.unwrap();
    assert_eq!(index.value_offset, pdo + 8);
    assert_eq!(
        &bytes[pdo as usize..pdo as usize + 4],
        &[0xE0, 0x7F, 0x10, 0x00]
    );
    assert_eq!(index.header, &bytes[..pdo as usize]);
    assert_eq!(index.spans.as_ref().unwrap()[2], (pdo + 8 + 1920, 960));
    assert!(index.complete);
}

#[test]
fn explicit_vr_big_endian_native() {
    let bytes = super::test_support::native_part10_ts(
        super::test_support::EXPLICIT_VR_BIG_ENDIAN,
        20,
        24,
        16,
        3,
    );
    let index = index_default(&bytes);
    let pdo = index.pixel_data_offset.unwrap();
    assert_eq!(index.value_offset, pdo + 12);
    assert_eq!(
        &bytes[pdo as usize..pdo as usize + 4],
        &[0x7F, 0xE0, 0x00, 0x10]
    );
    assert_eq!(index.value_length, 2880);
    assert_eq!(index.spans.as_ref().unwrap().len(), 3);
    assert!(index.complete);
}

#[test]
fn deflated_is_unsupported_transfer_syntax() {
    let bytes = super::test_support::deflated_part10();
    match index_frames(&mut Cursor::new(&bytes), &IndexFramesOptions::default()) {
        Err(super::types::ReadError::UnsupportedTransferSyntax { uid }) => {
            assert_eq!(
                uid,
                dcmnorm_dictionary::uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN
            )
        }
        other => panic!("expected UnsupportedTransferSyntax, got {other:?}"),
    }
}

#[test]
fn eot_length_too_long_falls_back_to_bot() {
    let mut bytes = encapsulated_part10(&jpeg_frames(3, 1), BotMode::Correct, true);
    assert_eq!(index_default(&bytes).method, Some(FrameIndexMethod::Eot));
    let marker = [0xE0, 0x7F, 0x02, 0x00, b'O', b'V'];
    let at = bytes.windows(6).position(|w| w == marker).unwrap() + 12;
    bytes[at..at + 8].copy_from_slice(&10_000u64.to_le_bytes());
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Bot));
    check_encapsulated_spans(&bytes, &index, 3);
}

/// `prefix` (a Part 10 header through an empty BOT item), then `fragments` 8-byte fragments,
/// every `per_frame`-th SOI-led, then the sequence delimiter: made up on read, never held.
struct ManyFragments {
    prefix: Vec<u8>,
    fragments: u64,
    per_frame: u64,
    pos: u64,
}

impl ManyFragments {
    fn len(&self) -> u64 {
        self.prefix.len() as u64 + self.fragments * 16 + 8
    }

    fn byte_at(&self, pos: u64) -> u8 {
        const ITEM: [u8; 8] = [0xFE, 0xFF, 0x00, 0xE0, 8, 0, 0, 0];
        const SOI: [u8; 8] = [0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0];
        const DELIMITER: [u8; 8] = [0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0];
        let Some(rel) = pos.checked_sub(self.prefix.len() as u64) else {
            return self.prefix[pos as usize];
        };
        let body = self.fragments * 16;
        if rel >= body {
            return DELIMITER[(rel - body) as usize];
        }
        let (k, at) = ((rel / 16), (rel % 16) as usize);
        match at {
            0..8 => ITEM[at],
            _ if k % self.per_frame == 0 => SOI[at - 8],
            _ => 0,
        }
    }
}

impl Read for ManyFragments {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = (self.len().saturating_sub(self.pos)).min(buf.len() as u64) as usize;
        for (i, byte) in buf[..n].iter_mut().enumerate() {
            *byte = self.byte_at(self.pos + i as u64);
        }
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for ManyFragments {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.pos = match pos {
            SeekFrom::Start(at) => at,
            SeekFrom::End(delta) => self.len().saturating_add_signed(delta),
            SeekFrom::Current(delta) => self.pos.saturating_add_signed(delta),
        };
        Ok(self.pos)
    }
}

#[test]
fn scan_fragment_ceiling_is_absolute() {
    // 2^17 frames of 33 fragments: 4,325,376 fragments, past the 2^22 kept whatever the frame
    // count (64 x 2^17 would keep 2^23, and group them into exactly 2^17 frames by SOI). Past
    // the ceiling the scan only counts: memory stays bounded however many frames are declared.
    let frames: u64 = 1 << 17;
    let per_frame = 33;
    let base = encapsulated_part10(&[vec![vec![0xFF, 0xD8]]], BotMode::Empty, false);
    let base = with_header(&base, |object| {
        set_number_of_frames(object, &frames.to_string())
    });
    // Pixel Data closes the object: header, empty BOT, one 2-byte item, delimiter.
    let pdo = base.len() - (12 + 8 + 10 + 8);
    assert_eq!(&base[pdo..pdo + 4], &[0xE0, 0x7F, 0x10, 0x00]);
    let mut source = ManyFragments {
        prefix: base[..pdo + 12 + 8].to_vec(),
        fragments: frames * per_frame,
        per_frame,
        pos: 0,
    };
    assert!(source.fragments > super::frame_index::MAX_SCAN_FRAGMENTS as u64);
    let index = index_frames(&mut source, &IndexFramesOptions::default()).unwrap();
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(u64::from(index.fragments), frames * per_frame);
    assert!(index.complete);
    assert_eq!(index.spans, None);
    assert_eq!(index.unsupported, Some("fragments_ambiguous"));

    // Under the ceiling the same layout groups by SOI.
    let mut source = ManyFragments {
        fragments: frames * 3,
        per_frame: 3,
        pos: 0,
        ..source
    };
    let index = index_frames(&mut source, &IndexFramesOptions::default()).unwrap();
    assert_eq!(index.spans.as_ref().map(Vec::len), Some(frames as usize));
}

#[test]
fn item_aligned_wrong_starts_fall_back_to_scan() {
    // 3 frames of 2 fragments. Frame 1's table start is moved to its second fragment: still on
    // an item tag, but not a frame's first fragment (no SOI). Both tables fall back to the scan.
    let frames = jpeg_frames(3, 2);
    let first_fragment = (8 + frames[1][0].len()) as u64;

    // The BOT.
    let mut bytes = encapsulated_part10(&frames, BotMode::Correct, false);
    let correct = index_default(&bytes);
    assert_eq!(correct.method, Some(FrameIndexMethod::Bot));
    let at = (correct.value_offset + 8 + 4) as usize;
    let entry = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
    bytes[at..at + 4].copy_from_slice(&(entry + first_fragment as u32).to_le_bytes());
    let moved = correct.spans.as_ref().unwrap()[1].0 + first_fragment;
    assert_eq!(
        &bytes[moved as usize..moved as usize + 4],
        &[0xFE, 0xFF, 0x00, 0xE0]
    );
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.spans, correct.spans);

    // The EOT (frame 1's length shrunk to fit the moved start).
    let mut bytes = encapsulated_part10(&frames, BotMode::Empty, true);
    let correct = index_default(&bytes);
    assert_eq!(correct.method, Some(FrameIndexMethod::Eot));
    let offsets = [0xE0, 0x7F, 0x01, 0x00, b'O', b'V'];
    let at = bytes.windows(6).position(|w| w == offsets).unwrap() + 12 + 8;
    let entry = u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
    bytes[at..at + 8].copy_from_slice(&(entry + first_fragment).to_le_bytes());
    let lengths = [0xE0, 0x7F, 0x02, 0x00, b'O', b'V'];
    let at = bytes.windows(6).position(|w| w == lengths).unwrap() + 12 + 8;
    bytes[at..at + 8].copy_from_slice(&(frames[1][1].len() as u64).to_le_bytes());
    let index = index_default(&bytes);
    assert_eq!(index.method, Some(FrameIndexMethod::Scan));
    assert_eq!(index.spans, correct.spans);

    // A codec without start markers (RLE) keeps trusting an item-aligned table.
    assert!(!super::frame_index::has_start_markers(
        "1.2.840.10008.1.2.5"
    ));
    for uid in [
        "1.2.840.10008.1.2.4.50",
        "1.2.840.10008.1.2.4.70",
        "1.2.840.10008.1.2.4.80",
        "1.2.840.10008.1.2.4.90",
        "1.2.840.10008.1.2.4.201",
        "1.2.840.10008.1.2.4.110",
        "1.2.840.10008.1.2.4.112",
    ] {
        assert!(super::frame_index::has_start_markers(uid), "{uid}");
    }
}

/// JPEG XL frames (a bare codestream or the container box) are grouped by their signature.
#[test]
fn scan_groups_jpeg_xl_frames() {
    let signatures: [&[u8]; 2] = [
        &[0xFF, 0x0A],
        &[0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20],
    ];
    for signature in signatures {
        let frames: Vec<Vec<Vec<u8>>> = (0..3)
            .map(|f| {
                (0..2)
                    .map(|k| {
                        let mut value = vec![f as u8 + 1; 24 + 2 * k];
                        if k == 0 {
                            value[..signature.len()].copy_from_slice(signature);
                        } else {
                            value[0] = 0x01;
                        }
                        value
                    })
                    .collect()
            })
            .collect();
        for uid in ["1.2.840.10008.1.2.4.110", "1.2.840.10008.1.2.4.112"] {
            let bytes = encapsulated_part10_ts(uid, &frames, BotMode::Empty, false);
            let index = index_default(&bytes);
            assert_eq!(index.method, Some(FrameIndexMethod::Scan), "{uid}");
            assert_eq!(index.fragments, 6, "{uid}");
            check_encapsulated_spans(&bytes, &index, 3);
        }
    }
}

/// A file whose "DICM" magic starts it (no 128-byte preamble) indexes with spans relative to
/// the file as given, not the file with a preamble.
#[test]
fn dicm_without_preamble_indexes() {
    let native = native_part10(8, 8, 16, 2);
    let encapsulated = encapsulated_part10(&jpeg_frames(3, 2), BotMode::Empty, true);
    for with in [native, encapsulated] {
        let without = with[128..].to_vec();
        let a = index_default(&with);
        let b = index_default(&without);
        assert_eq!(b.unsupported, a.unsupported);
        assert_eq!(b.method, a.method);
        assert_eq!(b.fragments, a.fragments);
        assert_eq!(b.value_offset + 128, a.value_offset);
        assert_eq!(
            b.pixel_data_offset.unwrap() + 128,
            a.pixel_data_offset.unwrap()
        );
        assert_eq!(b.header, with[128..a.pixel_data_offset.unwrap() as usize]);
        let shifted: Option<Vec<(u64, u64)>> = a
            .spans
            .as_ref()
            .map(|spans| spans.iter().map(|&(o, l)| (o - 128, l)).collect());
        assert_eq!(b.spans, shifted);
        assert!(b.spans.is_some());
    }
}

/// A normal Part 10 file whose preamble happens to start with "DICM" is not preamble-less.
#[test]
fn preamble_starting_with_dicm_indexes_as_part10() {
    let mut bytes = native_part10(8, 8, 16, 2);
    let plain = index_default(&bytes);
    bytes[..4].copy_from_slice(b"DICM");
    let index = index_default(&bytes);
    assert_eq!(index.value_offset, plain.value_offset);
    assert_eq!(index.pixel_data_offset, plain.pixel_data_offset);
    assert_eq!(index.spans, plain.spans);
    assert!(index.spans.is_some());
}

// ---- A prefix of the source (`IndexFramesOptions::available`) ----

/// The whole source, failing any read that touches a byte at or past `available`.
struct PrefixSource<'a> {
    inner: Cursor<&'a [u8]>,
    available: u64,
}

impl Read for PrefixSource<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let end = self.inner.position() + buf.len() as u64;
        assert!(
            buf.is_empty() || end <= self.available,
            "read to {end} with {} bytes there",
            self.available
        );
        self.inner.read(buf)
    }
}

impl Seek for PrefixSource<'_> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

/// Every field, as text: absent window values are NaN, which is not equal to itself.
fn text(index: &FrameIndex) -> String {
    format!("{index:?}")
}

fn try_prefix(
    bytes: &[u8],
    available: usize,
    use_offset_tables: bool,
) -> Result<FrameIndex, super::types::ReadError> {
    let mut source = PrefixSource {
        inner: Cursor::new(bytes),
        available: available as u64,
    };
    let options = IndexFramesOptions {
        available: Some(available as u64),
        use_offset_tables,
        ..IndexFramesOptions::default()
    };
    index_frames(&mut source, &options)
}

/// Indexes every prefix of `bytes` and checks each is the beginning of the whole index. Returns
/// how many frames each prefix length gave.
fn check_every_prefix(name: &str, bytes: &[u8], use_offset_tables: bool) -> Vec<usize> {
    let whole = index(
        bytes,
        &IndexFramesOptions {
            use_offset_tables,
            ..IndexFramesOptions::default()
        },
    );
    let whole_spans = whole.spans.clone().unwrap();
    let size = bytes.len();
    let prefixes: Vec<FrameIndex> = (0..=size)
        .map(|n| {
            try_prefix(bytes, n, use_offset_tables)
                .unwrap_or_else(|error| panic!("{name}: {n} of {size} bytes: {error}"))
        })
        .collect();
    assert!(text(&prefixes[size]) == text(&whole), "{name}: all of it");
    let counts: Vec<usize> = prefixes
        .iter()
        .map(|index| index.spans.as_ref().map_or(0, Vec::len))
        .collect();
    for (n, index) in prefixes.iter().enumerate() {
        let at = format!("{name}: {n} of {size} bytes");
        if index.complete {
            assert!(text(index) == text(&whole), "{at}");
            continue;
        }
        assert_eq!(index.unsupported, None, "{at}");
        let need = index.need_bytes.unwrap() as usize;
        assert!(need > n && need <= size, "{at}: needs {need}");
        // No prefix shorter than `need` gives more.
        for more in n..need {
            assert_eq!(counts[more], counts[n], "{at}: needs {need}, not {more}");
            assert_eq!(prefixes[more].pixel, index.pixel, "{at}, {more}");
        }
        assert!(n == 0 || counts[n] >= counts[n - 1], "{at}");
        if index.pixel.is_none() {
            // The header isn't all there.
            assert_eq!(index.spans, None, "{at}");
            assert_eq!(index.pixel_data_offset, None, "{at}");
            assert!(index.header.is_empty(), "{at}");
            assert!(n < whole.value_offset as usize, "{at}");
            continue;
        }
        assert!(n >= whole.value_offset as usize, "{at}");
        assert_eq!(index.pixel, whole.pixel, "{at}");
        assert_eq!(index.header, whole.header, "{at}");
        assert_eq!(index.pixel_data_offset, whole.pixel_data_offset, "{at}");
        assert_eq!(index.value_offset, whole.value_offset, "{at}");
        assert_eq!(
            index.values.as_ref().map(|v| &v.slope),
            whole.values.as_ref().map(|v| &v.slope)
        );
        let spans = index.spans.as_ref().unwrap();
        assert_eq!(spans[..], whole_spans[..spans.len()], "{at}");
        for &(offset, length) in spans {
            assert!(offset + length <= n as u64, "{at}");
        }
    }
    counts
}

/// RLE-like fragments: an RLE header of one segment, then filler.
fn rle_frames(frames: usize) -> Vec<Vec<Vec<u8>>> {
    (0..frames)
        .map(|f| {
            let mut value = vec![f as u8 + 1; 80 + 2 * f];
            value[..8].copy_from_slice(&[1, 0, 0, 0, 64, 0, 0, 0]);
            vec![value]
        })
        .collect()
}

const RLE: &str = "1.2.840.10008.1.2.5";

/// Frame `i` of a file of known fragments is given once the next frame's start is seen (its
/// item header and first 8 bytes), the last once the delimiter is.
fn expected_counts(bytes: &[u8], whole: &[(u64, u64)]) -> Vec<usize> {
    (0..=bytes.len() as u64)
        .map(|n| {
            let seen = whole.iter().skip(1).filter(|span| span.0 + 16 <= n).count();
            let (offset, length) = whole[whole.len() - 1];
            seen + usize::from(offset + length + 8 <= n)
        })
        .collect()
}

#[test]
fn prefix_native() {
    let big_endian = native_part10_ts(super::test_support::EXPLICIT_VR_BIG_ENDIAN, 6, 5, 16, 3);
    let implicit = native_part10_ts("1.2.840.10008.1.2", 6, 5, 16, 3);
    for (name, bytes) in [
        ("16 bit", native_part10(6, 5, 16, 4)),
        ("8 bit, padded", native_part10(5, 5, 8, 3)),
        ("one frame", native_part10(6, 5, 16, 1)),
        ("big endian", big_endian),
        ("implicit", implicit),
    ] {
        let counts = check_every_prefix(name, &bytes, true);
        for (n, &count) in counts.iter().enumerate() {
            let spans = index_default(&bytes).spans.unwrap();
            let whole = spans.iter().filter(|s| s.0 + s.1 <= n as u64).count();
            assert_eq!(count, whole, "{name}: {n}");
        }
    }
}

#[test]
fn prefix_encapsulated() {
    for (name, frames, bot, eot) in [
        ("BOT", jpeg_frames(5, 1), BotMode::Correct, false),
        (
            "BOT, 3 fragments",
            jpeg_frames(4, 3),
            BotMode::Correct,
            false,
        ),
        ("EOT", jpeg_frames(5, 1), BotMode::Empty, true),
        ("EOT, 3 fragments", jpeg_frames(4, 3), BotMode::Empty, true),
        ("both", jpeg_frames(3, 2), BotMode::Correct, true),
        ("no table", jpeg_frames(5, 1), BotMode::Empty, false),
        ("one frame, BOT", jpeg_frames(1, 3), BotMode::Correct, false),
        ("one frame", jpeg_frames(1, 3), BotMode::Empty, false),
    ] {
        let bytes = encapsulated_part10(&frames, bot, eot);
        let counts = check_every_prefix(name, &bytes, true);
        let spans = index_default(&bytes).spans.unwrap();
        assert_eq!(counts, expected_counts(&bytes, &spans), "{name}");
        check_every_prefix(name, &bytes, false);
    }
    let rle = encapsulated_part10_ts(RLE, &rle_frames(4), BotMode::Empty, false);
    let spans = index_default(&rle).spans.unwrap();
    assert_eq!(
        check_every_prefix("RLE, no table", &rle, true),
        expected_counts(&rle, &spans)
    );
    let rle = encapsulated_part10_ts(RLE, &rle_frames(4), BotMode::Correct, false);
    let last = check_every_prefix("RLE, BOT", &rle, true);
    assert!(last[rle.len() - 9] == 3);
}

/// Without a table, several fragments per frame can't be told from one (a frame that lost its
/// start marker) until there are more fragments than frames: nothing is guessed before that.
#[test]
fn prefix_fragments_without_table_are_not_guessed() {
    let bytes = encapsulated_part10(&jpeg_frames(4, 3), BotMode::Empty, false);
    let counts = check_every_prefix("no table, 3 fragments", &bytes, true);
    let spans = index_default(&bytes).spans.unwrap();
    // Fragment 5 is the second of frame 1.
    let fifth = (spans[1].0 + 8 + 26) as usize;
    assert_eq!(&bytes[fifth..fifth + 4], &[0xFE, 0xFF, 0x00, 0xE0]);
    assert_eq!((counts[fifth + 15], counts[fifth + 16]), (0, 1));
    assert_eq!(counts[spans[3].0 as usize + 16], 3);

    // One fragment per frame, frame 2 without its marker: what comes before it is given, what
    // comes after it only when every fragment has been counted.
    let mut frames = jpeg_frames(5, 1);
    frames[2][0][0] = 0;
    let bytes = encapsulated_part10(&frames, BotMode::Empty, false);
    let counts = check_every_prefix("frame without marker", &bytes, true);
    assert_eq!((counts[bytes.len() - 1], counts[bytes.len()]), (1, 5));
}

#[test]
fn prefix_defined_length_and_no_preamble() {
    for (bot, per_frame) in [(BotMode::Correct, 2), (BotMode::Empty, 1)] {
        let original = encapsulated_part10(&jpeg_frames(3, per_frame), bot, false);
        let (bytes, value_length) = defined_length_encapsulated(&original);
        let counts = check_every_prefix("defined length", &bytes, true);
        // Whole once the value is, whatever follows it.
        let end = (index_default(&bytes).value_offset + value_length) as usize;
        assert!(end < bytes.len());
        assert_eq!((counts[end - 1], counts[end]), (2, 3));
        assert!(try_prefix(&bytes, end, true).unwrap().complete);
    }
    for bytes in [
        native_part10(6, 5, 16, 3),
        encapsulated_part10(&jpeg_frames(3, 2), BotMode::Empty, true),
    ] {
        check_every_prefix("no preamble", &bytes[128..], true);
    }
}

/// A table the whole file's index rejects never gives a wrong frame while the file arrives.
#[test]
fn prefix_with_a_wrong_table() {
    let frames = jpeg_frames(5, 2);
    for shift in [-30, 2, 28] {
        let bytes = encapsulated_part10(&frames, BotMode::Shifted(shift), false);
        check_every_prefix("shifted", &bytes, true);
    }
    // Frame `wrong`'s start moved to its second fragment.
    for wrong in 1..5 {
        let mut bytes = encapsulated_part10(&frames, BotMode::Correct, false);
        let correct = index_default(&bytes);
        let at = correct.value_offset as usize + 8 + 4 * wrong;
        let entry = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        let moved = entry + 8 + frames[wrong][0].len() as u32;
        bytes[at..at + 4].copy_from_slice(&moved.to_le_bytes());
        for n in 0..bytes.len() {
            let index = try_prefix(&bytes, n, true).unwrap();
            // Only a start the whole file's check skips too can be off, and then only until
            // the bytes there show it.
            if index.method == Some(FrameIndexMethod::Scan) {
                let spans = index.spans.unwrap();
                assert_eq!(spans[..], correct.spans.as_ref().unwrap()[..spans.len()]);
            }
        }
        let bad = correct.spans.as_ref().unwrap()[wrong].0 as usize;
        let index = try_prefix(&bytes, bad + 70, true).unwrap();
        assert_eq!(index.method, Some(FrameIndexMethod::Scan), "{wrong}");
    }
}

/// Damage inside the prefix is what it is in the whole file; before it's reached it isn't there.
#[test]
fn prefix_with_damage() {
    let outcome = |result: Result<FrameIndex, super::types::ReadError>| match result {
        Ok(index) => Ok(text(&index)),
        Err(error) => Err(error.to_string()),
    };
    // A fragment's item tag overwritten: the index ends there, as the whole file's does.
    for (bot, use_tables) in [(BotMode::Empty, true), (BotMode::Correct, false)] {
        let mut bytes = encapsulated_part10(&jpeg_frames(5, 1), bot, false);
        let spans = index_default(&bytes).spans.unwrap();
        let bad = spans[3].0 as usize;
        bytes[bad..bad + 4].copy_from_slice(&[1, 2, 3, 4]);
        let whole = try_prefix(&bytes, bytes.len(), use_tables).unwrap();
        assert_eq!(whole.unsupported, Some("fragments_ambiguous"));
        for n in 0..=bytes.len() {
            let index = try_prefix(&bytes, n, use_tables).unwrap();
            if n >= bad + 8 {
                assert!(text(&index) == text(&whole), "{n}");
            } else {
                assert!(index.need_bytes.is_some(), "{n}");
                let found = index.spans.unwrap_or_default();
                assert_eq!(found[..], spans[..found.len()], "{n}");
            }
        }
    }
    // A header that can't be read, or that lies: an error as soon as the bytes that make it one
    // are there, and pending before.
    let native = native_part10(6, 5, 16, 3);
    let mut not_dicom = native.clone();
    not_dicom[128] = b'X';
    let mut bad_group = native.clone();
    bad_group[136] = b'X';
    let mut bad_syntax = native.clone();
    let at = native
        .windows(19)
        .position(|w| w == b"1.2.840.10008.1.2.1")
        .unwrap();
    bad_syntax[at] = b'9';
    let frames = with_header(&native, |object| set_number_of_frames(object, "4000"));
    let header_end = frames.len() - 180;
    let deflated = super::test_support::deflated_part10();
    for (name, bytes, known) in [
        ("not DICOM", not_dicom, 132),
        ("meta group", bad_group, 140),
        ("transfer syntax", bad_syntax, 600),
        ("number of frames", frames, header_end),
        ("deflated", deflated.clone(), deflated.len() - 1),
    ] {
        let whole = outcome(try_prefix(&bytes, bytes.len(), true));
        assert!(whole.is_err(), "{name}");
        let first = (0..=bytes.len())
            .find(|&n| try_prefix(&bytes, n, true).is_err())
            .unwrap();
        assert!(first <= known, "{name}: known at {first}, not {known}");
        for n in 0..bytes.len() {
            let result = outcome(try_prefix(&bytes, n, true));
            if n >= first {
                assert_eq!(result, whole, "{name}: {n}");
            } else {
                assert!(result.unwrap().contains("need_bytes: Some"), "{name}: {n}");
            }
        }
    }
}

/// A source that really is cut short gives, whole, what it gives today; and no pixel data is
/// only known at the end.
#[test]
fn prefix_of_cut_short_and_pixelless_sources() {
    for bytes in [
        encapsulated_part10(&jpeg_frames(4, 1), BotMode::Correct, false),
        encapsulated_part10(&jpeg_frames(4, 1), BotMode::Empty, false),
        native_part10(6, 5, 16, 3),
    ] {
        for cut in [1, 9, 20] {
            let bytes = &bytes[..bytes.len() - cut];
            let whole = index_default(bytes);
            assert_eq!(whole.need_bytes, None);
            assert!(text(&try_prefix(bytes, bytes.len(), true).unwrap()) == text(&whole));
            let spans = whole.spans.unwrap();
            for n in 0..bytes.len() {
                let index = try_prefix(bytes, n, true).unwrap();
                assert!(!index.complete);
                let need = index.need_bytes.unwrap() as usize;
                assert!(need > n && need <= bytes.len(), "{n}: needs {need}");
                let found = index.spans.unwrap_or_default();
                assert_eq!(found[..], spans[..found.len()], "{n}");
            }
        }
    }
    let native = native_part10(6, 5, 16, 1);
    let header = &native[..index_default(&native).pixel_data_offset.unwrap() as usize];
    let whole = index_default(header);
    assert_eq!(whole.unsupported, Some("no_pixel_data"));
    for n in 0..header.len() {
        let index = try_prefix(header, n, true).unwrap();
        assert_eq!((index.unsupported, index.complete), (None, false), "{n}");
        assert!(index.need_bytes.is_some());
    }
    assert!(text(&try_prefix(header, header.len(), true).unwrap()) == text(&whole));
}

/// A prefix that ends inside a long header value asks for the end of that value.
#[test]
fn prefix_inside_a_long_header_value() {
    let frames: Vec<Vec<Vec<u8>>> = (0..6000).map(|_| vec![fragment(true, 10, 1)]).collect();
    let bytes = encapsulated_part10(&frames, BotMode::Empty, true);
    let marker = [0xE0, 0x7F, 0x01, 0x00, b'O', b'V'];
    let value = bytes.windows(6).position(|w| w == marker).unwrap() + 12;
    for n in [value, value + 1, value + 20_000, value + 47_999] {
        let index = try_prefix(&bytes, n, true).unwrap();
        assert_eq!(index.need_bytes, Some(value as u64 + 48_000), "{n}");
    }
}
