//! The decoder forked from rust_h265, on the small streams of its own tests (see SOURCES.md) and on
//! our clips.
#![cfg(feature = "video-hevc")]

mod common;

use std::path::PathBuf;

use common::{clip, hash, is_damaged, manifest, run};
use dcmnorm_video::{hevc, index, Limits, VideoCodec, VideoError};
use sha2::{Digest, Sha256};

fn upstream(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../test/files/video/hevc/upstream")
        .join(name)
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(upstream(&format!("{name}.h265"))).unwrap()
}

/// Every frame in display order, its planes one after another.
fn decode(stream: &[u8]) -> Result<Vec<Vec<u8>>, VideoError> {
    let mut frames = Vec::new();
    hevc::decode_stream(stream, &Limits::default(), &mut |planes| {
        frames.push(planes.concat());
        Ok(())
    })?;
    Ok(frames)
}

fn sha256(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// The positions of the NAL units (after the start code) whose type `wanted` holds for, and the end.
fn nal_units(stream: &[u8], wanted: impl Fn(u8) -> bool) -> Vec<usize> {
    let codes = stream.windows(4).enumerate();
    let found = codes.filter(|(_, w)| w[..3] == [0, 0, 1] && wanted(w[3] >> 1 & 0x3f));
    found.map(|(i, _)| i + 3).collect()
}

fn slices(stream: &[u8]) -> Vec<usize> {
    nal_units(stream, |nal_type| nal_type < 32)
}

/// `stream` without the NAL unit at `at`, from its start code to the next.
fn without(stream: &[u8], at: usize) -> Vec<u8> {
    let next = nal_units(stream, |_| true).into_iter().find(|&n| n > at);
    let end = next.map_or(stream.len(), |n| n - 3);
    [&stream[..at - 3], &stream[end..]].concat()
}

fn damage(result: Result<Vec<Vec<u8>>, VideoError>) -> String {
    match result {
        Err(VideoError::Damaged { reason, .. }) => reason,
        other => panic!("{:?}", other.map(|frames| frames.len())),
    }
}

/// The hashes are of the output of FFmpeg, or of the reference decoder (HM) for the range
/// extensions that FFmpeg lacks.
#[test]
fn upstreams_streams_decode_exactly() {
    for (name, frames, hash) in [
        (
            "10bit_128x128", // Main 10
            3,
            "27867ceb486a4a0996970873ee0725c1e82ee72a585e5e51c4939eb6916059c9",
        ),
        (
            "bframes3_128x128", // a pyramid of B frames
            10,
            "0c56f162732109b9e03899b73cadbb64ad6759c48814e60bad58767c08ec3c80",
        ),
        (
            "constrained_intra_128x128", // intra prediction from intra blocks only
            4,
            "5306a3cb6d71fc1ead86e18e455c528bb01ea763087fc179726c4f80b54502e0",
        ),
        (
            "ctu64_wpp", // a substream for each row of blocks
            5,
            "de7a1ac668d67e19fb052beb7cd5577d3f40bb2b7244dd82b421d98ead1f702c",
        ),
        (
            "delta_qp_groups_hm_416x240", // quantiser groups
            4,
            "8e0729fae2ac52d719064fe0c94bfc20ad62a0fa075f903b09d9101c13307240",
        ),
        (
            "inter420_100x68", // width not a multiple of the block size
            12,
            "ec32cfc3861ee0271af780ea66b115e580b50aa7ee4501794b05d692e1accaaf",
        ),
        (
            "inter444_100x68",
            12,
            "e9c237e4ec5c484e858a3b1ab01e30413ad18fdb012e1df61573bbed77160d36",
        ),
        (
            "inter444_10bit_96x96",
            12,
            "d020419204a17df1ee813095cc6495f1accbde67d2e36637b787857448e97c48",
        ),
        (
            "inter444_96x96",
            8,
            "8f9dc649f02205e8df26aab4192f6cc36c4f22edc6009705ad21b2aba98296a2",
        ),
        (
            "inter444_b_96x96",
            12,
            "d0b0bf1e5513db8a92a4ebf02f7ff3b65cc4750b3c2f62ed46a97a93e773c50c",
        ),
        (
            "motion_320x240", // P and B frames, no loop filters
            20,
            "5b7faa6a62ba7932fc643a3b668b1dfc06cae44bfec43651de4b59a1c3aa35fb",
        ),
        (
            "multi_slice_sao_deblock_256x256", // filters across slices
            3,
            "3a8a37e3bd30b6b19b56b59945c6c6d97723b0b3161da20e985bf314800d3c83",
        ),
        (
            "open_gop_cra", // a CRA picture in the middle
            170,
            "864f167b0b161b89d6bf855345280ed1b0f5abbdc27d322851b017e2acd3a2d4",
        ),
        (
            "pcm444_10bit_hm_64x64",
            1,
            "a82e4946d42bb50dbe1741aa8ad21a01ff4c3d9c7df99e04a57cfabdc5d45e03",
        ),
        (
            "pcm_hm_64x64", // raw blocks
            1,
            "f893ddcb970048ea87f2c2e2dbb2058152c625305adbd0fee5988b1c1bfb9853",
        ),
        (
            "pmerge_level3_hm_416x240", // parallel merge level 3
            4,
            "40e75a9535304a3cb50a5ebce908f40991f16e2b48a789d1707f2113ecba443c",
        ),
        (
            "rext_bypass_align_hm_444_96x64",
            5,
            "33ea5e4e900abeb4d6e86a4380d8b68f44fc0a8b8714900a2e6d4ac4fbdc9638",
        ),
        (
            "rext_ccp_hm_444_64x64",
            1,
            "75233ed530402a8e3d7779d8237fb43750eab6358b06647b3ea325cfc5a4d1e0",
        ),
        (
            "rext_chroma_qp_adj_dep_hm_444_96x64",
            5,
            "4081d3ee2eda3e78a8ec1101a96e64d445a450891edb0b319b8038c4b246d761",
        ),
        (
            "rext_chroma_qp_adj_hm_444_96x64",
            5,
            "3d7cf6860d67488fb42bc6cf5cb713e0920f1699685ff57e1c759c066ee8668a",
        ),
        (
            "rext_hp_wp_hm_444_96x64",
            5,
            "8cd1a02bd582e6bdbc9bb04c5dbc49268c8a5f7110cd1958beb1cf7d7bc48929",
        ),
        (
            "rext_implicit_rdpcm_hm_444_64x64",
            1,
            "87df856a2ada4648a62572fac3f5b22159f5c74aa4483ceb6001ad1c4e4959a5",
        ),
        (
            "rext_lossless_rot_rdpcm_hm_444_96x64",
            5,
            "0edb56876a266b124bff4c7491768db10246444a839eb62ae40ebc5cc4674df7",
        ),
        (
            "rext_rice_wpp_hm_444_96x64",
            5,
            "93269487838c988d25bc472347b34527d219690215035ccfd49404e83db5d1d9",
        ),
        (
            "rext_ts32_12bit_hm_444_12bit_96x64",
            5,
            "fe33ab56c97e76f2e4d9da5fa4dace3f08ba1735f74e4f27b712d0bb334aa892",
        ),
        (
            "seek_to_cra", // from that CRA picture on: its RASL pictures are not shown
            20,
            "aac9bf6f5be286020b9e73170e0c6cb0f058aa642e03340dd264726017bc3a80",
        ),
        (
            "signhide_scaling_320x240", // sign hiding and the default scaling lists
            10,
            "ff3e179ade08f6b3111c5b21d576605f5ee4d22b3ad5747f15c2d78dcbd2e512",
        ),
        (
            "tiles_hm_lf_across_832x256", // filters across tiles
            4,
            "1e687da4160ec0543db3e00f73a8ce92328dc3058b91b70b46b39511624eaeaf",
        ),
        (
            "tiles_hm_no_lf_across_832x256", // no filters across tiles
            4,
            "cad2c0739f8275782631dde5815d8841ffea42568ee52804146c6b40553b22d2",
        ),
        (
            "tiles_inter_kvazaar_384x256", // tiles
            8,
            "5a1d4639e2fbaec4e76ba9d766be598bf4dbef39d5b636cc4c88554e7793b95b",
        ),
        (
            "tiles_resize", // two sizes, one picture parameter set
            4,
            "bc55385a64e5e0392c10cfc693b87c51db67bfd2a8b2b8f9613f091b9483b8ea",
        ),
        (
            "transquant_bypass_64x64", // lossless blocks
            2,
            "6bf3ca6a6ce625fbde46994777239aae61d3b92b75729cece0945f89edec1435",
        ),
        (
            "tskip_128x128", // transform skip
            3,
            "0b4ace7f469d9fcd377efb0a8b9512697e89a3f04a5e726ff9d7f06f4e14c6af",
        ),
    ] {
        let decoded = decode(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(decoded.len(), frames, "{name}");
        assert_eq!(sha256(&decoded.concat()), hash, "{name}");
    }
}

/// Our clips. A damaged one comes out whole, with exactly the damaged frames marked: the manifest has
/// them from the stream's reference structure.
#[test]
fn clips_decode_exactly_and_mark_damaged_frames() {
    let (mut sound, mut damaged) = (0, 0);
    for entry in manifest() {
        let name = entry["file"].as_str().unwrap();
        if !name.ends_with(".hevc") {
            continue;
        }
        let stream = clip(name).data;
        let ix = index(&stream, VideoCodec::Hevc, &Limits::default()).unwrap();
        let (frames, result) = run(&stream, &ix, 0..ix.frame_count());
        result.unwrap();
        let frames: Vec<_> = frames
            .iter()
            .map(|(_, frame)| (!is_damaged(frame)).then(|| hash(frame)))
            .collect();
        let hashes = entry["decoded_sha256"].as_array().unwrap();
        let hashes: Vec<_> = hashes
            .iter()
            .map(|h| h.as_str().map(String::from))
            .collect();
        assert!(frames == hashes, "{name}");
        if entry["damaged_frames"].as_array().unwrap().is_empty() {
            let decoded = decode(&stream).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(decoded.len(), hashes.len(), "{name}");
            sound += 1;
        } else {
            damage(decode(&stream));
            damaged += 1;
        }
    }
    assert_eq!((sound, damaged), (7, 2));
}

#[test]
fn unsupported_formats_are_refused_by_name() {
    assert_eq!(
        decode(&read("unsupported_422_x265_64x64")),
        Err(VideoError::Unsupported("HEVC 4:2:2 chroma".into()))
    );
}

#[test]
fn a_frame_above_the_limits_is_refused() {
    let stream = read("inter420_100x68");
    // It is coded as 104x72, but the limits are on what is shown. (The coded size has its own check:
    // see every_sps_in_use_is_checked_against_the_limits in hevc_index.rs.)
    let run = |width, height| {
        let limits = Limits::with_max_size(width, height);
        hevc::decode_stream(&stream, &limits, &mut |_| Ok(()))
    };
    let (width, height) = (100, 68);
    let too_large = Err(VideoError::TooLarge { width, height });
    assert_eq!(run(99, 68), too_large);
    assert_eq!(run(100, 67), too_large);
    assert_eq!(run(100, 68), Ok(()));
}

/// Streams that upstream's fuzzing found to panic, hang or allocate without bound once. In most of
/// them the NAL unit that did it comes after one that is refused, so the real decoder, which goes on
/// after an error, is what matters here.
#[test]
fn fuzzed_streams_do_not_panic() {
    let mut files: Vec<_> = std::fs::read_dir(upstream("fuzz"))
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    files.sort();
    assert_eq!(files.len(), 39);
    let mut indexed = 0;
    for file in files {
        println!("{}", file.display()); // Which one, should it panic.
        let stream = std::fs::read(&file).unwrap();
        if let Ok(ix) = index(&stream, VideoCodec::Hevc, &Limits::default()) {
            let (frames, result) = run(&stream, &ix, 0..ix.frame_count());
            result.unwrap();
            assert_eq!(frames.len() as u32, ix.frame_count());
            indexed += 1;
        }
        let _ = decode(&stream);
    }
    assert!(indexed >= 1, "{indexed}");
}

/// The decoder reads zeros past the end of a slice; it must notice instead of filling the picture.
#[test]
fn a_cut_slice_is_an_error() {
    let stream = read("motion_320x240");
    let first = slices(&stream)[0];
    for len in [200, 1000, 2000] {
        let reason = damage(decode(&stream[..first + len]));
        assert!(reason.contains("read past the end"), "{len}: {reason}");
    }
}

/// With a substream for each row of blocks, bits lost from one row must not go unnoticed because
/// the next has a start of its own.
#[test]
fn a_damaged_substream_is_an_error() {
    let stream = read("ctu64_wpp");
    let first = slices(&stream)[0];
    let mut unnoticed = 0;
    for at in (first + 40..first + 1000).step_by(16) {
        let mut damaged = stream.clone();
        damaged[at..at + 4].fill(0x55);
        unnoticed += usize::from(decode(&damaged).is_ok());
    }
    // Wrong bits that happen to end at the right place cannot be noticed.
    assert!(unnoticed <= 1, "{unnoticed}");
}

#[test]
fn a_lost_slice_is_an_error() {
    let stream = read("multi_slice_sao_deblock_256x256");
    for at in slices(&stream) {
        damage(decode(&without(&stream, at)));
    }
}

/// Losing the end of one picture and the start of the next leaves slices that look like one.
#[test]
fn slices_of_two_pictures_do_not_make_one() {
    let stream = read("multi_slice_sao_deblock_256x256");
    let all = slices(&stream);
    let starts = |&&at: &&usize| stream[at + 2] & 0x80 != 0;
    let second = *all.iter().filter(starts).nth(1).unwrap();
    let n = all.iter().position(|&at| at == second).unwrap();
    assert!(n >= 2, "one slice a picture");
    let cut = [&stream[..all[n - 1] - 3], &stream[all[n + 1] - 3..]].concat();
    let reason = damage(decode(&cut));
    assert!(reason.contains("another picture"), "{reason}");
}

/// A picture predicted from one that is not there is not shown as if it were good.
#[test]
fn a_lost_reference_is_an_error() {
    let stream = read("motion_320x240");
    let second = slices(&stream)[1];
    let reason = damage(decode(&without(&stream, second)));
    assert!(reason.contains("missing from the stream"), "{reason}");
}
