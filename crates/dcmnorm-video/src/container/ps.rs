//! MPEG program stream: pack headers and PES packets. The first video stream of the wanted codec
//! is returned.

use super::{be16, codec_name, codec_of_stream_type, note_distinct, note_loss};
use crate::{VideoCodec, VideoError};

/// Payload bytes of each video stream kept to tell its codec from the first start codes.
const SNIFF: usize = 4096;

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

/// Calls `f(code, body, clipped)` for every packet that has a length field (PES, stream map,
/// system header...). `clipped` is set when the file ends inside the packet. Program end codes
/// are stepped over: joined program streams are read through.
fn walk(data: &[u8], mut f: impl FnMut(u8, &[u8], bool)) {
    let mut pos = 0usize;
    while let Some(at) = next_system_code(data, pos) {
        match data[at + 3] {
            0xB9 => pos = at + 4,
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
            code => {
                let Some(length) = be16(data, at + 4) else {
                    return;
                };
                let body_start = at + 6;
                let (end, clipped) = if length == 0 {
                    (
                        next_system_code(data, body_start).unwrap_or(data.len()),
                        false,
                    )
                } else {
                    let end = body_start + length as usize;
                    (end.min(data.len()), end > data.len())
                };
                f(code, &data[body_start.min(end)..end], clipped);
                pos = end;
            }
        }
    }
}

/// Where the elementary stream data starts inside a PES body (after the length field), and
/// whether the payload is scrambled; both the MPEG-2 and the older MPEG-1 header layouts.
fn pes_payload(body: &[u8]) -> Option<(usize, bool)> {
    let first = *body.first()?;
    if first & 0xC0 == 0x80 {
        let offset = 3 + *body.get(2)? as usize;
        return (offset <= body.len()).then_some((offset, (first >> 4) & 3 != 0));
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
    (i <= body.len()).then_some((i, false))
}

/// The codec of a stream from its first start codes (no stream map to ask).
fn sniff_codec(bytes: &[u8]) -> Option<VideoCodec> {
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i..i + 3] == [0, 0, 1] {
            let b = bytes[i + 3];
            // MPEG-1/2 sequence header; H.264 SPS (nal_ref_idc is never 0 for it); HEVC VPS
            // or SPS.
            if b == 0xB3 {
                return Some(VideoCodec::Mpeg2);
            }
            if b < 0x80 && b & 0x1F == 7 && b & 0x60 != 0 {
                return Some(VideoCodec::H264);
            }
            if b < 0x80 && matches!((b >> 1) & 0x3F, 32 | 33) {
                return Some(VideoCodec::Hevc);
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    None
}

enum Kind {
    Known(VideoCodec),
    UnknownType(u8),
    Unidentified,
}

pub(crate) fn extract(
    data: &[u8],
    codec: VideoCodec,
) -> Result<(Vec<u8>, Option<String>), VideoError> {
    // Pass 1: the stream map and, for each video stream in order of appearance, its first bytes.
    let mut map: Vec<(u8, u8)> = Vec::new(); // (stream_id, stream_type)
    let mut streams: Vec<(u8, Vec<u8>)> = Vec::new();
    walk(data, |code, body, _| {
        if code == 0xBC {
            read_stream_map(body, &mut map);
        } else if (0xE0..=0xEF).contains(&code) {
            let at = streams.iter().position(|s| s.0 == code).unwrap_or_else(|| {
                streams.push((code, Vec::new()));
                streams.len() - 1
            });
            let sniff = &mut streams[at].1;
            if let (true, Some((off, _))) = (sniff.len() < SNIFF, pes_payload(body)) {
                let room = SNIFF - sniff.len();
                sniff.extend_from_slice(&body[off..(off + room).min(body.len())]);
            }
        }
    });
    if streams.is_empty() {
        return Err(VideoError::NotVideo(
            "the program stream has no video".into(),
        ));
    }

    // The stream map is authoritative when it names the stream.
    let mut chosen = None;
    let (mut others, mut unknown) = (Vec::new(), None);
    for (id, sniff) in &streams {
        let kind = match map.iter().find(|m| m.0 == *id) {
            Some(&(_, t)) => codec_of_stream_type(t).map_or(Kind::UnknownType(t), Kind::Known),
            None => sniff_codec(sniff).map_or(Kind::Unidentified, Kind::Known),
        };
        match kind {
            Kind::Known(c) if c == codec => {
                chosen = Some(*id);
                break;
            }
            Kind::Known(c) => note_distinct(&mut others, codec_name(c)),
            Kind::UnknownType(t) => unknown = unknown.or(Some(t)),
            Kind::Unidentified => {}
        }
    }
    let Some(chosen) = chosen else {
        return Err(if let Some(t) = unknown.filter(|_| others.is_empty()) {
            VideoError::Unsupported(format!("program stream video of type 0x{t:02X}"))
        } else if others.is_empty() {
            VideoError::NotVideo("the codec of the program stream's video is not recognised".into())
        } else {
            VideoError::NotVideo(format!(
                "the program stream holds {} video, not {}",
                others.join("/"),
                codec_name(codec)
            ))
        });
    };

    // Pass 2: the chosen stream's payload.
    let mut out = Vec::new();
    let mut incomplete = None;
    let mut scrambled = false;
    walk(data, |code, body, clipped| {
        if code != chosen {
            return;
        }
        match pes_payload(body) {
            Some((off, s)) => {
                scrambled |= s;
                out.extend_from_slice(&body[off..]);
            }
            // The file ending inside the header is just a cut; anything else is damage.
            None if clipped => {}
            None => note_loss(&mut incomplete, || {
                "a program stream video packet has a damaged header".into()
            }),
        }
    });
    if scrambled {
        return Err(VideoError::Unsupported("scrambled program stream".into()));
    }
    if out.is_empty() {
        return Err(VideoError::NotVideo(
            "the program stream's video carries no data".into(),
        ));
    }
    Ok((out, incomplete))
}

/// Program stream map: (stream_id, stream_type) pairs of its elementary streams.
fn read_stream_map(body: &[u8], map: &mut Vec<(u8, u8)>) {
    let Some(info) = be16(body, 2) else { return };
    let Some(len_at) = 4usize.checked_add(info as usize) else {
        return;
    };
    let Some(map_len) = be16(body, len_at) else {
        return;
    };
    let mut i = len_at + 2;
    let end = i.saturating_add(map_len as usize).min(body.len());
    while i + 4 <= end {
        if map.len() < 256 {
            map.push((body[i + 1], body[i]));
        }
        i += 4 + be16(body, i + 2).unwrap_or(0) as usize;
    }
}
