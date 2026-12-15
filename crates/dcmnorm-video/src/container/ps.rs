//! MPEG program stream: pack headers and PES packets. The first video stream of the wanted codec
//! is returned.

use super::{be16, codec_name, codec_of_stream_type, note_distinct, note_loss};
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
                    f(code, &[], true);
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

/// Tells a stream's codec from its start codes when no stream map names it. Bytes are fed in
/// order, across packet boundaries, and nothing is stored: the whole stream is looked at.
///
/// Program streams are only allowed for MPEG-2 (PS3.5), so MPEG-1/2 is the answer unless the
/// stream shows H.264 or HEVC. A stream may start in the middle of a GOP, so a single start
/// code byte proves little: MPEG-2 slice codes 0x27 and 0x40-0x43 look like an H.264 SPS or
/// HEVC parameter sets.
#[derive(Default)]
struct Sniffer {
    zeros: u8,
    stage: Stage,
    previous_code: Option<u8>,
    sps_seen: bool,
    mpeg: bool,
    hevc: bool,
    h264: bool,
}

#[derive(Default, Clone, Copy)]
enum Stage {
    #[default]
    Scan,
    /// The byte after `00 00 01`.
    Code,
    /// After code 0x40 or 0x42: HEVC's NAL header continues with 0x01.
    HevcSecond,
    /// After a possible H.264 SPS code: its profile_idc.
    Profile,
}

/// profile_idc values H.264 defines.
const H264_PROFILES: [u8; 16] = [
    44, 66, 77, 83, 86, 88, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244,
];

impl Sniffer {
    fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.push(b);
        }
    }

    fn push(&mut self, b: u8) {
        match self.stage {
            Stage::Scan => {
                if b == 1 && self.zeros >= 2 {
                    self.stage = Stage::Code;
                    self.zeros = 0;
                } else {
                    self.zeros = if b == 0 { (self.zeros + 1).min(2) } else { 0 };
                }
            }
            Stage::Code => {
                self.stage = Stage::Scan;
                self.zeros = u8::from(b == 0);
                self.code(b);
            }
            Stage::HevcSecond => {
                self.stage = Stage::Scan;
                self.zeros = u8::from(b == 0);
                self.hevc |= b == 1;
            }
            Stage::Profile => {
                self.stage = Stage::Scan;
                self.zeros = u8::from(b == 0);
                self.sps_seen = H264_PROFILES.contains(&b);
            }
        }
    }

    fn code(&mut self, b: u8) {
        // A plausible SPS must be followed by a PPS (nal_unit_type 8).
        if self.sps_seen && b < 0x80 && b & 0x1F == 8 {
            self.h264 = true;
        }
        self.sps_seen = false;
        // Sequence header, extension, GOP header; or a picture followed by a slice.
        if matches!(b, 0xB3 | 0xB5 | 0xB8) || (self.previous_code == Some(0) && b == 1) {
            self.mpeg = true;
        }
        self.previous_code = Some(b);
        if b == 0x40 || b == 0x42 {
            self.stage = Stage::HevcSecond;
        } else if b < 0x80 && b & 0x1F == 7 && b & 0x60 != 0 {
            self.stage = Stage::Profile;
        }
    }

    fn codec(&self) -> VideoCodec {
        if self.mpeg {
            VideoCodec::Mpeg2
        } else if self.hevc {
            VideoCodec::Hevc
        } else if self.h264 {
            VideoCodec::H264
        } else {
            VideoCodec::Mpeg2
        }
    }
}

enum Kind {
    Known(VideoCodec),
    UnknownType(u8),
}

pub(crate) fn extract(
    data: &[u8],
    codec: VideoCodec,
) -> Result<(Vec<u8>, Option<String>), VideoError> {
    // Pass 1: the stream map and, for each video stream in order of appearance, a sniffer over
    // its payload and whether it is scrambled.
    let mut map: Vec<(u8, u8)> = Vec::new(); // (stream_id, stream_type)
    let mut streams: Vec<(u8, Sniffer, bool)> = Vec::new();
    walk(data, |code, body, _| {
        if code == 0xBC {
            read_stream_map(body, &mut map);
        } else if (0xE0..=0xEF).contains(&code) {
            let at = streams.iter().position(|s| s.0 == code).unwrap_or_else(|| {
                streams.push((code, Sniffer::default(), false));
                streams.len() - 1
            });
            if let Some((off, scrambled)) = pes_payload(body) {
                streams[at].2 |= scrambled;
                // Ciphertext says nothing about the codec.
                if !scrambled {
                    streams[at].1.feed(&body[off..]);
                }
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
    for (id, sniffer, scrambled) in &streams {
        let kind = match map.iter().find(|m| m.0 == *id) {
            Some(&(_, t)) => codec_of_stream_type(t).map_or(Kind::UnknownType(t), Kind::Known),
            // It may be the wanted one.
            None if *scrambled => {
                return Err(VideoError::Unsupported("scrambled program stream".into()));
            }
            None => Kind::Known(sniffer.codec()),
        };
        match kind {
            Kind::Known(c) if c == codec => {
                chosen = Some(*id);
                break;
            }
            Kind::Known(c) => note_distinct(&mut others, codec_name(c)),
            Kind::UnknownType(t) => unknown = unknown.or(Some(t)),
        }
    }
    let Some(chosen) = chosen else {
        return Err(if let Some(t) = unknown.filter(|_| others.is_empty()) {
            VideoError::WrongCodec(format!(
                "program stream video of type 0x{t:02X}, not {}",
                codec_name(codec)
            ))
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
        if clipped {
            note_loss(&mut incomplete, || {
                "the program stream ends inside a video packet".into()
            });
        }
        match pes_payload(body) {
            Some((off, s)) => {
                scrambled |= s;
                out.extend_from_slice(&body[off..]);
            }
            // A header cut by the end of the file is already reported above.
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
    // One that is not in force yet (current_next_indicator) says nothing about this data.
    if body.first().is_none_or(|b| b & 0x80 == 0) {
        return;
    }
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
