//! `index_frames` over synthetic Part 10 sources: native multi-frame, encapsulated with an
//! Extended Offset Table, a Basic Offset Table (right and wrong), or neither (the fragment scan),
//! truncated sources, bounded windowed reads, and per-frame rescale values.

use std::io::{Cursor, Read, Seek, SeekFrom};

use super::frame_index::{index_frames, FrameIndex, FrameIndexMethod, IndexFramesOptions};
use super::test_support::{
    encapsulated_part10, native_part10, write_synthetic_enhanced, BotMode, SyntheticStack,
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
