//! The decoder forked from rust_h264, on the small streams of its own tests (see SOURCES.md).
#![cfg(feature = "video-h264")]

mod common;

use std::path::PathBuf;

use common::{bytes, clip, run, sha256};
use dcmnorm_video::{index, Frame, FrameStatus, Limits, VideoCodec, VideoError};

fn upstream(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../test/files/video/h264/upstream")
        .join(name)
}

fn decode(stream: &[u8]) -> Result<Vec<Frame>, VideoError> {
    let ix = index(stream, VideoCodec::H264, &Limits::default())?;
    let (frames, result) = run(stream, &ix, 0..ix.frame_count());
    result.map(|()| frames.into_iter().map(|(_, frame)| frame).collect())
}

/// What no clip of ours holds: field pictures, long-term references, explicit weights in B slices,
/// raw macroblocks, and picture order count types 1 and 2. The hashes are of FFmpeg's output.
#[test]
fn the_reference_encoders_streams_decode_exactly() {
    for (name, frames, hash) in [
        (
            "jm_field_flat", // I and P fields, one colour
            1,
            "cb11e05cb5da949c0e0f5b5a7cb310df35a96a22c45d1ada70d950859fe697d1",
        ),
        (
            "jm_field_grad", // coefficients in field scan order
            1,
            "2b2fbe7ee3042c1c8df4155b3b3432bce7513db1cd59f86e8cf25fdafbbca0a7",
        ),
        (
            "jm_field_i", // the bottom field predicted from the top one
            1,
            "1cb93d8ee002e26dbfc73dfd12d461c59eb1bae4f28e35c3453e2106d1e76f3d",
        ),
        (
            "jm_field_chroma", // chroma vectors between fields of opposite parity
            1,
            "4415973bb18e8dde0ebf118997230e63af726ed1ccf2e1586b2b25c69821405e",
        ),
        (
            "jm_field_p", // reference lists of fields
            4,
            "8f60779e679a866b3633b6f2ef83ee5343c0a30fe65d64021b768450b9d6e459",
        ),
        (
            "jm_field_cabac",
            1,
            "1cb93d8ee002e26dbfc73dfd12d461c59eb1bae4f28e35c3453e2106d1e76f3d",
        ),
        (
            "jm_field_crop", // jm_field_p cropped left, top and right
            4,
            "ea608973a2ca218e6365424268cfb1372bdd75570d33e2777bc252061b94b2c4",
        ),
        (
            "jm_ltr_cavlc",
            8,
            "93676e704bb594c0017b8a8267f5a955046f14750b29dd67768185e5747cc861",
        ),
        (
            "jm_ltr_cabac",
            8,
            "93676e704bb594c0017b8a8267f5a955046f14750b29dd67768185e5747cc861",
        ),
        (
            "jm_weighted_b_explicit",
            8,
            "a9fafcad4adc4e4ec0130aefc9c0e03ddfc50575d2a735f92b00d08acc9e9ab9",
        ),
        (
            "jm_ipcm_cavlc",
            4,
            "b82a3341fa7816a3ac178ce7b02f0f9b8f3db19c4da00d49eee21da89966e3cb",
        ),
        (
            "jm_ipcm_cabac",
            4,
            "b82a3341fa7816a3ac178ce7b02f0f9b8f3db19c4da00d49eee21da89966e3cb",
        ),
        (
            "jm_poc_type1",
            6,
            "6149e152b3362bac911940e7c2b74f919734b29d33d9fa49b2427bffd7f83e94",
        ),
        (
            "jm_poc_type2",
            6,
            "6149e152b3362bac911940e7c2b74f919734b29d33d9fa49b2427bffd7f83e94",
        ),
    ] {
        let stream = std::fs::read(upstream(&format!("{name}.h264"))).unwrap();
        let decoded = decode(&stream).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(decoded.len(), frames, "{name}");
        assert!(decoded.iter().all(|f| f.status == FrameStatus::Good));
        let samples: Vec<u8> = decoded.iter().flat_map(bytes).collect();
        assert_eq!(sha256(&samples), hash, "{name}");
    }
}

#[test]
fn unsupported_formats_are_refused_by_name() {
    for (name, what) in [
        ("unsupported_444", "4:4:4 chroma"),
        ("unsupported_420_9bit", "bit depth other than 8 or 10"),
        ("unsupported_lossless", "lossless (transform bypass) coding"),
    ] {
        let stream = std::fs::read(upstream(&format!("{name}.h264"))).unwrap();
        let expected = VideoError::Unsupported(format!("H.264 {what}"));
        assert_eq!(decode(&stream), Err(expected), "{name}");
    }
}

/// Streams that upstream's fuzzing found to panic or overflow once. Each is decoded as far as it
/// goes, past everything that is damaged.
#[test]
fn fuzzed_streams_do_not_panic() {
    let mut files: Vec<_> = std::fs::read_dir(upstream("fuzz"))
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    files.sort();
    assert_eq!(files.len(), 37);
    let mut frames = 0;
    for file in files {
        println!("{}", file.display()); // Which one, should it panic.
        let stream = std::fs::read(&file).unwrap();
        frames += match decode(&stream) {
            Ok(decoded) => decoded.len(),
            // Nothing of those would be decoded, so each size gets a stream of its own.
            Err(VideoError::Unsupported(what)) if what.contains("frame size") => {
                let decoded = with_one_sps(&stream).into_iter().map(|s| decode(&s));
                decoded.map(|d| d.map_or(0, |d| d.len())).sum()
            }
            Err(_) => 0,
        };
    }
    assert!(frames > 300, "{frames}");
}

/// For each sequence parameter set the stream without the others.
fn with_one_sps(stream: &[u8]) -> Vec<Vec<u8>> {
    let starts: Vec<usize> = (0..stream.len())
        .filter(|&at| stream[at..].starts_with(&[0, 0, 1]))
        .chain([stream.len()])
        .collect();
    let nals: Vec<&[u8]> = starts.windows(2).map(|w| &stream[w[0]..w[1]]).collect();
    let is_sps = |nal: &[u8]| nal.get(3).is_some_and(|header| header & 0x1F == 7);
    let keep = (0..nals.len()).filter(|&n| is_sps(nals[n]));
    keep.map(|keep| {
        let kept = (0..nals.len()).filter(|&n| n == keep || !is_sps(nals[n]));
        kept.flat_map(|n| nals[n].to_vec()).collect()
    })
    .collect()
}

/// The decoder reads zeros past the end of a slice; it must notice instead of filling the picture.
#[test]
fn a_cut_cabac_slice_is_damaged() {
    let stream = clip("h264/h264_cabac.h264").data;
    let idr = stream
        .windows(4)
        .position(|w| w == [0, 0, 1, 0x65])
        .unwrap();
    match &decode(&stream[..idr + 1000]).unwrap()[0].status {
        FrameStatus::Damaged(reason) => {
            assert!(reason.contains("CABAC read past the end"), "{reason}")
        }
        other => panic!("{other:?}"),
    }
}
