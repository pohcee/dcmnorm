//! Shared test helpers: the clips under test/files/video, their manifest entries and the frame
//! numbers drawn in them; decoding, and cutting and changing MPEG-2 streams.
#![allow(dead_code)]

pub mod h264;
pub mod hevc;

use std::ops::Range;
use std::path::PathBuf;

use dcmnorm_video::{
    decode_frames, decode_segment, index, Frame, FrameStatus, Limits, Plane, Samples, VideoCodec,
    VideoError, VideoIndex,
};
use sha2::{Digest, Sha256};

pub struct Clip {
    pub data: Vec<u8>,
    /// The clip's manifest.json entry.
    pub entry: serde_json::Value,
}

fn video_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video")
}

/// Every entry of manifest.json.
pub fn manifest() -> Vec<serde_json::Value> {
    let manifest = std::fs::read_to_string(video_dir().join("manifest.json")).unwrap();
    serde_json::from_str(&manifest).unwrap()
}

/// `name` is the manifest's `file`, like `mpeg2/ipb_closed.m2v`.
pub fn clip(name: &str) -> Clip {
    let entry = manifest()
        .iter()
        .find(|e| e["file"] == name)
        .unwrap_or_else(|| panic!("{name} is not in the manifest"))
        .clone();
    let data = std::fs::read(video_dir().join(name)).unwrap();
    Clip { data, entry }
}

pub fn sha256(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// A frame's planes, one after another; samples above 8 bits as two bytes, the low one first.
pub fn bytes(frame: &Frame) -> Vec<u8> {
    let mut out = Vec::new();
    for plane in &frame.planes {
        match &plane.samples {
            Samples::U8(samples) => out.extend(samples),
            Samples::U16(samples) => out.extend(samples.iter().flat_map(|v| v.to_le_bytes())),
        }
    }
    out
}

/// As scripts/video-reference.py takes it.
pub fn hash(frame: &Frame) -> String {
    sha256(&bytes(frame))
}

/// The frame number drawn in the top 16 rows (see make_clips.py): block `b` of 16x16 luma pixels
/// from the left is white if bit `b` is set, else black. Panics when a block is neither.
pub fn read_marker(frame: &Frame) -> u16 {
    read_marker_of(&frame.planes[0])
}

/// [`read_marker`] on the luma plane alone.
pub fn read_marker_of(y: &Plane) -> u16 {
    let Samples::U8(samples) = &y.samples else {
        panic!("markers are only drawn in 8-bit clips");
    };
    let mut number = 0;
    for b in 0..(y.width / 16).min(16) {
        // Away from the edges, which lossy coding smears.
        let inner: Vec<u32> = (4..12)
            .flat_map(|row| &samples[row * y.width + b * 16 + 4..][..8])
            .map(|&v| u32::from(v))
            .collect();
        let mean = inner.iter().sum::<u32>() / inner.len() as u32;
        let spread = inner.iter().max().unwrap() - inner.iter().min().unwrap();
        assert!(
            !(40..=210).contains(&mean) && spread <= 40,
            "marker block {b} is unclear (mean {mean}, spread {spread})"
        );
        number |= u16::from(mean > 126) << b;
    }
    number
}

// ---- MPEG-2 streams --------------------------------------------------------------------------

pub fn index_of(stream: &[u8]) -> VideoIndex {
    index(stream, VideoCodec::Mpeg2, &Limits::default()).unwrap()
}

/// What `decode_frames` passes to its sink, and how it ended.
pub fn run(
    stream: &[u8],
    ix: &VideoIndex,
    wanted: Range<u32>,
) -> (Vec<(u32, Frame)>, Result<(), VideoError>) {
    let mut out = Vec::new();
    let result = decode_frames(stream, ix, wanted, &mut |n, f| {
        out.push((n, f));
        Ok(())
    });
    (out, result)
}

pub fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let ix = index_of(stream);
    let (out, result) = run(stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert_eq!(out.len(), ix.units.len());
    out.into_iter()
        .enumerate()
        .map(|(n, (i, f))| {
            assert_eq!(n, i as usize, "frames must come in display order");
            f
        })
        .collect()
}

pub fn one(stream: &[u8], ix: &VideoIndex, frame: u32) -> Frame {
    let segment = ix.segment_of(frame).unwrap();
    let mut frames = decode_segment(stream, ix, segment, frame..frame + 1).unwrap();
    assert_eq!(frames.len(), 1);
    frames.remove(0)
}

/// Positions of every `00 00 01 code`.
pub fn find_codes(stream: &[u8], code: u8) -> Vec<usize> {
    let found = stream.windows(4).enumerate();
    found
        .filter(|(_, w)| **w == [0, 0, 1, code])
        .map(|(i, _)| i)
        .collect()
}

/// `intra` with only its first sequence header (and that header's extensions) left.
pub fn one_sequence_header() -> Vec<u8> {
    without_repeated_sequence_headers(&clip("mpeg2/intra.m2v").data)
}

/// Every sequence header but the first goes, with its extensions up to the GOP header behind it.
pub fn without_repeated_sequence_headers(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut from = 0;
    for s in find_codes(data, 0xB3).into_iter().skip(1) {
        out.extend_from_slice(&data[from..s]);
        from = s + find_codes(&data[s..], 0xB8)[0];
    }
    out.extend_from_slice(&data[from..]);
    assert_eq!(find_codes(&out, 0xB3).len(), 1);
    out
}

/// Where picture `n`'s slices start, which is also the end of its extensions.
pub fn first_slice(data: &[u8], n: usize) -> usize {
    let picture = find_codes(data, 0)[n];
    let slices = find_codes(data, 1);
    slices.into_iter().find(|&s| s > picture).unwrap()
}

/// A quant matrix extension that loads an intra matrix: 8, then `value` everywhere else.
pub fn intra_matrix_ext(value: u8) -> Vec<u8> {
    // Id 3, the load flag, and the matrix from the next bit on.
    let mut bits = vec![0b0011_1000];
    let matrix: Vec<u8> = [8].into_iter().chain([value; 63]).collect();
    for i in 0..64 {
        let next = matrix.get(i + 1).copied().unwrap_or(0);
        bits.push(matrix[i] << 3 | next >> 5);
    }
    [&[0, 0, 1, 0xB5][..], &bits].concat()
}

pub fn insert(data: &[u8], at: usize, what: &[u8]) -> Vec<u8> {
    [&data[..at], what, &data[at..]].concat()
}

pub fn is_damaged(frame: &Frame) -> bool {
    matches!(frame.status, FrameStatus::Damaged(_))
}

/// Checks that the frames for which `damaged` holds say so, and that all others are right.
pub fn assert_damaged(what: &str, stream: &[u8], plain: &[Frame], damaged: impl Fn(usize) -> bool) {
    let ix = index_of(stream);
    let frames = all_frames(stream);
    assert_eq!(frames.len(), plain.len(), "{what}");
    for (n, frame) in frames.iter().enumerate() {
        assert_eq!(is_damaged(frame), damaged(n), "{what}: {n}");
        assert!(damaged(n) || *frame == plain[n], "{what}: frame {n}");
        assert!(one(stream, &ix, n as u32) == *frame, "{what}: {n} alone");
    }
}

pub fn cut(stream: &[u8], range: Range<usize>) -> Vec<u8> {
    [&stream[..range.start], &stream[range.end..]].concat()
}

/// Where the bytes of unit `n` (in decode order) are.
pub fn unit_bytes(ix: &VideoIndex, n: usize) -> Range<usize> {
    ix.units[n].offset..ix.units[n].offset + ix.units[n].len
}

/// Checks that every frame that claims to be good has the pixels of a frame of `plain`, in order,
/// and that frames come out the same when decoded alone (some of them, or this takes minutes).
/// Returns which are damaged.
pub fn assert_good_means_good(what: &str, stream: &[u8], plain: &[Frame]) -> Vec<bool> {
    let ix = index_of(stream);
    let frames = all_frames(stream);
    let mut from = 0;
    for (n, frame) in frames.iter().enumerate() {
        if !is_damaged(frame) {
            let found = plain[from..].iter().position(|p| p.planes == frame.planes);
            from += 1 + found.unwrap_or_else(|| panic!("{what}: frame {n} is wrong but good"));
        }
        if n % 8 == stream.len() % 8 {
            assert!(one(stream, &ix, n as u32) == *frame, "{what}: {n} alone");
        }
    }
    frames.iter().map(is_damaged).collect()
}

/// Checks what must hold for the index of any MPEG-2 stream, however damaged.
pub fn assert_index_holds(ix: &VideoIndex, stream_len: usize) {
    assert_units_hold(ix, stream_len);
    assert_references_inside(ix);
}

/// Checks what must hold for the index of any stream of any codec, however damaged.
pub fn assert_units_hold(ix: &VideoIndex, stream_len: usize) {
    let mut seen = vec![false; ix.units.len()];
    for u in &ix.units {
        let shown = seen.get_mut(u.display_index as usize);
        let shown = shown.expect("a display index past the last frame");
        assert!(!std::mem::replace(shown, true), "two units show one frame");
    }
    for w in ix.units.windows(2) {
        assert_eq!(w[0].offset + w[0].len, w[1].offset, "units must join up");
    }
    let last = ix.units.last().unwrap();
    assert!(last.offset + last.len <= stream_len);
    assert_frames_cover(ix);
}

pub fn assert_frames_cover(ix: &VideoIndex) {
    let mut next = 0;
    for s in &ix.segments {
        assert_eq!(s.frames.start, next);
        assert!(s.frames.end > s.frames.start);
        next = s.frames.end;
    }
    assert_eq!(next, ix.frame_count());
    for f in 0..ix.frame_count() {
        let k = ix.segment_of(f).unwrap();
        assert!(ix.segments[k].frames.contains(&f));
    }
    assert_eq!(ix.segment_of(ix.frame_count()), None);
}

/// Every frame of a segment has its units, and the references they predict from (the last
/// reference before a P, the last two before a B), inside the segment's `units`. Only for MPEG-2:
/// in H.264 a picture behind an IDR picture may do with that one alone.
pub fn assert_references_inside(ix: &VideoIndex) {
    for seg in &ix.segments {
        for u in seg.units.clone() {
            let unit = &ix.units[u as usize];
            if !seg.frames.contains(&unit.display_index) {
                continue;
            }
            let refs = (0..u as usize).rev().filter(|&i| ix.units[i].reference);
            let need = if unit.reference { 1 } else { 2 };
            if unit.keyframe {
                continue;
            }
            for r in refs.take(need) {
                assert!(
                    r as u32 >= seg.units.start,
                    "unit {u} needs reference {r} before its segment {:?}",
                    seg.units
                );
            }
        }
    }
}

/// Packs (value, bit count) pairs, zero-padding the last byte.
pub fn pack(fields: &[(u64, u32)]) -> Vec<u8> {
    let mut bits = Vec::new();
    for &(v, n) in fields {
        for i in (0..n).rev() {
            bits.push(((v >> i) & 1) as u8);
        }
    }
    bits.chunks(8)
        .map(|c| {
            c.iter()
                .enumerate()
                .fold(0u8, |a, (i, b)| a | (b << (7 - i)))
        })
        .collect()
}

pub fn code(c: u8, payload: &[u8]) -> Vec<u8> {
    [&[0, 0, 1, c][..], payload].concat()
}

/// Gives sequence header `n` an intra matrix: 8, then `value` everywhere else.
pub fn with_sequence_matrix(data: &[u8], n: usize, value: u8) -> Vec<u8> {
    // The flag is the second lowest bit of byte 11. The matrix starts with that byte's last bit.
    let at = find_codes(data, 0xB3)[n];
    let matrix: Vec<u8> = [8].into_iter().chain([value; 63]).collect();
    let mut header = data[at..at + 12].to_vec();
    assert_eq!(header[11] & 3, 0);
    header[11] |= 2 | matrix[0] >> 7;
    for i in 0..64 {
        let next = matrix.get(i + 1).map_or(0, |m| m >> 7);
        header.push(matrix[i] << 1 | next);
    }
    [&data[..at], &header, &data[at + 12..]].concat()
}

// ---- Random damage ---------------------------------------------------------------------------

/// A small generator whose state depends on the seed and the mutation's number alone, so that one
/// mutation can be repeated without those before it.
pub struct Random(u64);

impl Random {
    pub fn new(seed: u64, number: u32) -> Self {
        // Not the constant below, or each mutation would repeat the numbers of the one before.
        Random(seed ^ u64::from(number).wrapping_mul(0xD6E8_FEB8_6659_FD93))
    }

    /// The next number below `limit` (SplitMix64).
    pub fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) % limit as u64) as usize
    }
}
