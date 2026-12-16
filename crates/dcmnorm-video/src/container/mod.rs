//! Containers around video streams. A DICOM video fragment holds its stream bare or inside an
//! MPEG transport stream, MPEG program stream or MP4 file; `elementary_stream` returns the bare
//! stream (H.264 and HEVC as Annex B, parameter sets first).
//!
//! Everything here reads attacker-controlled bytes: sizes and counts are checked before they are
//! used, nothing recurses on file structure, and output is never larger than the input justifies.

mod mp4;
mod ps;
mod ts;
#[cfg(feature = "video-h264")]
pub(crate) mod write;

use std::borrow::Cow;

use crate::{VideoCodec, VideoError};

/// What wraps the video stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Container {
    Bare,
    MpegTs,
    MpegPs,
    Mp4,
}

/// Annex B start code written in front of every NAL unit taken out of an MP4.
pub(crate) const START_CODE: [u8; 4] = [0, 0, 0, 1];

/// Decide from the content what `data` is. Unknown content is `Bare`: the codec's own index step
/// rejects anything that is not video. Only a bounded prefix is looked at.
pub fn detect(data: &[u8]) -> Container {
    // A bare MPEG-2 stream starts 00 00 01 B3 and is left alone. Packs, or video PES packets on
    // their own (MPEG-PES), start with codes that no bare stream starts with.
    // An MP4 whose first box is 435, 442 or 480 to 495 bytes long starts with them too, as its
    // size: it is one only where a box of a known type is framed by that size, which a header,
    // pack or packet does not do by chance.
    if let Some([0, 0, 1, code @ (0xB3 | 0xBA | 0xE0..=0xEF)]) = data.get(..4) {
        return if mp4::first_box_is_framed(data) {
            Container::Mp4
        } else if *code == 0xB3 {
            Container::Bare
        } else {
            Container::MpegPs
        };
    }
    if mp4::looks_like_mp4(data) {
        return Container::Mp4;
    }
    if ts::layout(data).is_some() {
        return Container::MpegTs;
    }
    Container::Bare
}

/// The bare stream of a video track, and what the container is known to have lost.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Track<'a> {
    pub stream: Cow<'a, [u8]>,
    /// What the container lost (packets, samples), if anything. The frames that are there must
    /// still decode; this lets the caller report the loss.
    pub incomplete: Option<String>,
}

/// The first video track of `codec` as a bare stream. Borrowed when the input is already bare.
pub fn elementary_stream(data: &[u8], codec: VideoCodec) -> Result<Track<'_>, VideoError> {
    let owned = |(stream, incomplete): (Vec<u8>, Option<String>)| Track {
        stream: Cow::Owned(stream),
        incomplete,
    };
    match detect(data) {
        Container::Bare if ts::is_204(data) => Err(VideoError::Unsupported(
            "204-byte transport stream packets".into(),
        )),
        Container::Bare => Ok(Track {
            stream: Cow::Borrowed(data),
            incomplete: None,
        }),
        Container::MpegTs => ts::extract(data, codec).map(owned),
        Container::MpegPs => ps::extract(data, codec).map(owned),
        Container::Mp4 => mp4::extract(data, codec).map(owned),
    }
}

/// Adds `item` to a short list of distinct names for an error message; the list stays small
/// however hostile the input.
pub(crate) fn note_distinct(list: &mut Vec<String>, item: impl Into<String>) {
    const MAX: usize = 8;
    let item = item.into();
    if list.len() < MAX && !list.contains(&item) {
        list.push(item);
    }
}

/// Records the first thing a container lost.
pub(crate) fn note_loss(slot: &mut Option<String>, why: impl FnOnce() -> String) {
    if slot.is_none() {
        *slot = Some(why());
    }
}

pub(crate) fn codec_name(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::Mpeg2 => "MPEG-2",
        VideoCodec::H264 => "H.264",
        VideoCodec::Hevc => "HEVC",
    }
}

/// Codec of an MPEG system stream type (PMT and PSM `stream_type`).
pub(crate) fn codec_of_stream_type(t: u8) -> Option<VideoCodec> {
    match t {
        0x01 | 0x02 => Some(VideoCodec::Mpeg2),
        0x1B => Some(VideoCodec::H264),
        0x24 => Some(VideoCodec::Hevc),
        _ => None,
    }
}

pub(crate) fn damaged(reason: impl Into<String>) -> VideoError {
    VideoError::Damaged {
        frame: None,
        reason: reason.into(),
    }
}

pub(crate) fn be16(d: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(
        d.get(at..at.checked_add(2)?)?.try_into().ok()?,
    ))
}

pub(crate) fn be32(d: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        d.get(at..at.checked_add(4)?)?.try_into().ok()?,
    ))
}

pub(crate) fn be64(d: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(
        d.get(at..at.checked_add(8)?)?.try_into().ok()?,
    ))
}
