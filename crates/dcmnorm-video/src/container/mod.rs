//! Containers around video streams. A DICOM video fragment holds its stream bare or inside an
//! MPEG transport stream, MPEG program stream or MP4 file; `elementary_stream` returns the bare
//! stream (H.264 and HEVC as Annex B, parameter sets first).
//!
//! Everything here reads attacker-controlled bytes: sizes and counts are checked before they are
//! used, nothing recurses on file structure, and output is never larger than the input justifies.

mod mp4;
mod ps;
mod ts;

use std::borrow::Cow;

use crate::{VideoCodec, VideoError};

/// What wraps the video stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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
    // A bare MPEG-2 stream starts 00 00 01 B3 and is left alone.
    if data.starts_with(&[0, 0, 1, 0xB3]) {
        return Container::Bare;
    }
    if data.starts_with(&[0, 0, 1, 0xBA]) {
        return Container::MpegPs;
    }
    if mp4::looks_like_mp4(data) {
        return Container::Mp4;
    }
    if ts::layout(data).is_some() {
        return Container::MpegTs;
    }
    Container::Bare
}

/// The first video track of `codec` as a bare stream. Borrowed when the input is already bare.
pub fn elementary_stream(data: &[u8], codec: VideoCodec) -> Result<Cow<'_, [u8]>, VideoError> {
    match detect(data) {
        Container::Bare => Ok(Cow::Borrowed(data)),
        Container::MpegTs => ts::extract(data, codec).map(Cow::Owned),
        Container::MpegPs => ps::extract(data, codec).map(Cow::Owned),
        Container::Mp4 => mp4::extract(data, codec).map(Cow::Owned),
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
