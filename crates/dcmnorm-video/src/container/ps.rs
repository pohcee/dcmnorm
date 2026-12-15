//! MPEG program stream: pack headers and PES packets; the first video stream is returned.

use super::{be16, codec_name, codec_of_stream_type};
use crate::{VideoCodec, VideoError};

/// Next `00 00 01 xx` at or after `from` with xx >= 0xB9. Those codes are the system layer's;
/// video elementary streams only use 0x00-0xB8, so this also finds the end of a PES packet whose
/// length is 0. Each byte is looked at once.
fn next_system_code(data: &[u8], from: usize) -> Option<usize> {
    let mut i = from.checked_add(2)?;
    while i + 1 < data.len() {
        match data[i] {
            1 if data[i - 1] == 0 && data[i - 2] == 0 && data[i + 1] >= 0xB9 => return Some(i - 2),
            0 | 1 => i += 1,
            _ => i += 3, // no start code prefix can end at i, i+1 or i+2
        }
    }
    None
}

/// Where the elementary stream data starts inside a PES body (after the length field), for
/// both the MPEG-2 and the older MPEG-1 header layouts.
fn payload_offset(body: &[u8]) -> Option<usize> {
    let first = *body.first()?;
    if first & 0xC0 == 0x80 {
        return Some(3 + *body.get(2)? as usize);
    }
    let mut i = 0;
    while *body.get(i)? == 0xFF {
        i += 1; // stuffing
    }
    if body[i] & 0xC0 == 0x40 {
        i += 2; // STD buffer size
    }
    match *body.get(i)? {
        b if b & 0xF0 == 0x20 => i += 5,
        b if b & 0xF0 == 0x30 => i += 10,
        0x0F => i += 1,
        _ => return None,
    }
    Some(i)
}

pub(crate) fn extract(data: &[u8], codec: VideoCodec) -> Result<Vec<u8>, VideoError> {
    let mut out = Vec::new();
    let mut stream_id: Option<u8> = None;
    let mut map: Vec<(u8, u8)> = Vec::new(); // (stream_id, stream_type) from the stream map
    let mut pos = 0usize;

    while let Some(at) = next_system_code(data, pos) {
        let code = data[at + 3];
        match code {
            0xB9 => break, // program end
            0xBA => {
                // Pack header: MPEG-2 has stuffing after 14 bytes, MPEG-1 is 12 bytes flat.
                let marker = data.get(at + 4).copied().unwrap_or(0);
                pos = if marker & 0xC0 == 0x40 {
                    let stuffing = data.get(at + 13).map_or(0, |b| (b & 7) as usize);
                    at + 14 + stuffing
                } else if marker & 0xF0 == 0x20 {
                    at + 12
                } else {
                    at + 4
                };
            }
            _ => {
                let Some(length) = be16(data, at + 4) else {
                    break;
                };
                let body_start = at + 6;
                let end = if length == 0 {
                    next_system_code(data, body_start).unwrap_or(data.len())
                } else {
                    (body_start + length as usize).min(data.len())
                };
                let body = &data[body_start.min(end)..end];
                if code == 0xBC {
                    read_stream_map(body, &mut map);
                } else if (0xE0..=0xEF).contains(&code) && stream_id.is_none_or(|s| s == code) {
                    stream_id = Some(code);
                    if let Some(off) = payload_offset(body) {
                        out.extend_from_slice(body.get(off..).unwrap_or(&[]));
                    }
                }
                pos = end;
            }
        }
    }

    let Some(sid) = stream_id else {
        return Err(VideoError::NotVideo(
            "the program stream has no video".into(),
        ));
    };
    // Without a stream map the stream is MPEG-1 or MPEG-2 video.
    let found = map
        .iter()
        .find(|&&(id, _)| id == sid)
        .and_then(|&(_, t)| codec_of_stream_type(t))
        .unwrap_or(VideoCodec::Mpeg2);
    if found != codec {
        return Err(VideoError::NotVideo(format!(
            "the program stream holds {} video, not {}",
            codec_name(found),
            codec_name(codec)
        )));
    }
    Ok(out)
}

/// Program stream map: (type, id) pairs of its elementary streams.
fn read_stream_map(body: &[u8], map: &mut Vec<(u8, u8)>) {
    let Some(info) = be16(body, 2) else { return };
    let Some(len_at) = 4usize.checked_add(info as usize) else {
        return;
    };
    let Some(map_len) = be16(body, len_at) else {
        return;
    };
    let mut i = len_at + 2;
    let end = (i + map_len as usize).min(body.len());
    while i + 4 <= end {
        let (stream_type, id) = (body[i], body[i + 1]);
        if map.len() < 256 {
            map.push((id, stream_type));
        }
        i += 4 + be16(body, i + 2).unwrap_or(0) as usize;
    }
}
