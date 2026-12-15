//! MPEG-2 video (ISO/IEC 13818-2).

mod decode;
mod headers;
mod idct;
mod vlc;

pub(crate) use decode::SegmentDecoder;

use headers::{
    extension_id, frame_rate, parse_display_ext, parse_picture, parse_picture_coding,
    parse_quant_matrix_ext, parse_sequence, parse_sequence_ext, PictureType, Sequence, SequenceExt,
    StartCodes, EXTENSION, GROUP, PICTURE, SEQUENCE, SEQUENCE_END, USER_DATA,
};

use crate::segment::{plan, AccessUnit};
use crate::{ColorInfo, Limits, Rational, VideoCodec, VideoError, VideoIndex};

/// What the first sequence header (and its extension) says about the stream.
struct Info {
    width: u32,
    height: u32,
    chroma: u32,
    progressive: bool,
    rate: Option<Rational>,
}

/// Which headers are in force for the slices after `at`, until the next entry. A picture's headers
/// can lie far before it, so the index lists them once and the decoder never searches backwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HeadersInForce {
    /// Position of the header that made the change.
    at: usize,
    /// Position of the latest sequence header.
    sequence: usize,
    /// Position of the latest quant matrix extension since then that loads an intra matrix.
    intra_matrix: Option<usize>,
}

/// A coded picture, field or frame, before fields are paired.
struct Pic {
    /// Where its bytes start, including any sequence or GOP header in front of it.
    start: usize,
    kind: PictureType,
    temporal_reference: u32,
    /// 1 top field, 2 bottom field, 3 frame.
    structure: u32,
    /// A sequence or GOP header came right before: a new frame starts here.
    after_header: bool,
}

/// A picture header read but not yet given its structure, which the next start code tells.
struct OpenPic {
    start: usize,
    kind: PictureType,
    temporal_reference: u32,
    after_header: bool,
}

/// What followed a sequence header.
enum Following {
    /// Something other than a sequence extension: an MPEG-1 stream, or one that lost it.
    Nothing,
    /// A sequence extension that cannot be read (damaged).
    Unreadable,
    Extension(SequenceExt),
}

/// Which headers may legally have extensions after them; scalable extensions count only there.
#[derive(PartialEq)]
enum After {
    Other,
    Sequence,
    Picture,
}

/// Takes in a sequence header whose extension, if any, is known. False when it is to be ignored.
fn finish_sequence(
    first: &mut Option<Info>,
    seq: &Sequence,
    following: Following,
    limits: &Limits,
) -> Result<bool, VideoError> {
    let ext = match following {
        Following::Extension(e) => Some(e),
        // A damaged header says nothing; a later repeat may be good.
        Following::Unreadable => return Ok(false),
        Following::Nothing => None,
    };
    if let Some(info) = first {
        check_repeat(info, seq, ext.as_ref())?;
        return Ok(true);
    }
    // MPEG-1 has no sequence extension.
    let ext = ext.ok_or_else(|| VideoError::Unsupported("MPEG-1 video".into()))?;
    let (width, height) = full_size(seq, Some(&ext));
    if width > limits.max_width || height > limits.max_height {
        return Err(VideoError::TooLarge { width, height });
    }
    match ext.chroma {
        1 => {}
        2 => return Err(VideoError::Unsupported("MPEG-2 4:2:2 chroma format".into())),
        _ => return Err(VideoError::Unsupported("MPEG-2 4:4:4 chroma format".into())),
    }
    *first = Some(Info {
        width,
        height,
        chroma: ext.chroma,
        progressive: ext.progressive,
        rate: frame_rate(seq.frame_rate_code, ext.rate_n, ext.rate_d),
    });
    Ok(true)
}

fn full_size(seq: &Sequence, ext: Option<&SequenceExt>) -> (u32, u32) {
    (
        seq.width | ext.map_or(0, |e| e.width_ext << 12),
        seq.height | ext.map_or(0, |e| e.height_ext << 12),
    )
}

/// A repeated sequence header must describe the same pictures as the first.
fn check_repeat(info: &Info, seq: &Sequence, ext: Option<&SequenceExt>) -> Result<(), VideoError> {
    // Without an extension only the low 12 bits of the size are known.
    let expected = if ext.is_some() {
        (info.width, info.height)
    } else {
        (info.width & 0xFFF, info.height & 0xFFF)
    };
    let changed = if full_size(seq, ext) != expected {
        "frame size"
    } else if ext.is_some_and(|e| e.progressive != info.progressive) {
        "progressive_sequence"
    } else if ext.is_some_and(|e| e.chroma != info.chroma) {
        "chroma format"
    } else {
        return Ok(());
    };
    Err(VideoError::Unsupported(format!(
        "a change of {changed} within a stream"
    )))
}

pub(crate) fn index(stream: &[u8], limits: &Limits) -> Result<VideoIndex, VideoError> {
    let mut codes = StartCodes::new(stream).peekable();
    let mut info: Option<Info> = None;
    let mut color: Option<ColorInfo> = None;
    let mut pics: Vec<Pic> = Vec::new();
    // A sequence header waits for the start code after it, which must be its extension.
    let mut open_seq: Option<(usize, Sequence)> = None;
    let mut headers: Vec<HeadersInForce> = Vec::new();
    let mut open_pic: Option<OpenPic> = None;
    // Start of the sequence or GOP header that begins the next picture's unit.
    let mut pending: Option<usize> = None;
    let mut sequence_end: Option<usize> = None;
    let mut after = After::Other;

    let flush_pic = |open: Option<OpenPic>, structure: u32, pics: &mut Vec<Pic>| {
        if let Some(o) = open {
            pics.push(Pic {
                start: o.start,
                kind: o.kind,
                temporal_reference: o.temporal_reference,
                structure,
                after_header: o.after_header,
            });
        }
    };

    while let Some((pos, code)) = codes.next() {
        let end = codes.peek().map_or(stream.len(), |&(p, _)| p);
        // Start codes can overlap (00 00 01 00 00 01 ..), leaving a header with no body.
        let body = stream.get(pos + 4..end).unwrap_or(&[]);
        let is_ext = code == EXTENSION;

        if let Some((at, seq)) = open_seq.take() {
            let following = if is_ext && extension_id(body) == Some(1) {
                parse_sequence_ext(body).map_or(Following::Unreadable, Following::Extension)
            } else {
                Following::Nothing
            };
            if finish_sequence(&mut info, &seq, following, limits)? {
                headers.push(HeadersInForce {
                    at,
                    sequence: at,
                    intra_matrix: None,
                });
            }
        }
        if open_pic.is_some() {
            let structure = if is_ext {
                parse_picture_coding(body).map_or(3, |c| c.structure)
            } else {
                3
            };
            flush_pic(open_pic.take(), structure, &mut pics);
        }

        match code {
            SEQUENCE => {
                pending.get_or_insert(pos);
                open_seq = parse_sequence(body).map(|seq| (pos, seq));
            }
            GROUP => {
                pending.get_or_insert(pos);
            }
            EXTENSION => match extension_id(body) {
                Some(2) if color.is_none() && after == After::Sequence => {
                    color = parse_display_ext(body)
                }
                Some(3) if after == After::Picture => {
                    let loads = matches!(parse_quant_matrix_ext(body), Some(Some(_)));
                    if let (true, Some(&last)) = (loads, headers.last()) {
                        headers.push(HeadersInForce {
                            at: pos,
                            intra_matrix: Some(pos),
                            ..last
                        });
                    }
                }
                Some(5) if after == After::Sequence => {
                    return Err(VideoError::Unsupported(
                        "MPEG-2 scalable video (sequence scalable extension)".into(),
                    ))
                }
                Some(9) if after == After::Picture => {
                    return Err(VideoError::Unsupported(
                        "MPEG-2 scalable video (spatial scalability)".into(),
                    ))
                }
                Some(10) if after == After::Picture => {
                    return Err(VideoError::Unsupported(
                        "MPEG-2 scalable video (temporal scalability)".into(),
                    ))
                }
                _ => {}
            },
            PICTURE => {
                if info.is_none() {
                    return Err(VideoError::NotVideo(
                        "a picture comes before any valid MPEG-2 sequence header".into(),
                    ));
                }
                // A header too short or with a forbidden type is not a picture we can list.
                if let Some(h) = parse_picture(body) {
                    open_pic = Some(OpenPic {
                        start: pending.unwrap_or(pos),
                        kind: h.kind,
                        temporal_reference: h.temporal_reference,
                        after_header: pending.is_some(),
                    });
                    pending = None;
                    sequence_end = None;
                }
            }
            SEQUENCE_END => sequence_end = Some(pos),
            _ => {}
        }
        // User data and extensions keep the context; any other code (a slice, GOP) ends it.
        match code {
            SEQUENCE => after = After::Sequence,
            PICTURE => after = After::Picture,
            EXTENSION | USER_DATA => {}
            _ => after = After::Other,
        }
    }
    if let Some((_, seq)) = open_seq.take() {
        finish_sequence(&mut info, &seq, Following::Nothing, limits)?;
    }
    flush_pic(open_pic.take(), 3, &mut pics);

    let info = info.ok_or_else(|| VideoError::NotVideo("no MPEG-2 sequence header".into()))?;
    if pics.is_empty() {
        return Err(VideoError::NotVideo("the stream holds no pictures".into()));
    }

    let units = build_units(&pics, sequence_end.unwrap_or(stream.len()))?;
    let segments = plan(&units);
    Ok(VideoIndex {
        codec: VideoCodec::Mpeg2,
        width: info.width,
        height: info.height,
        frame_rate: info.rate,
        color: color.unwrap_or_default(),
        interlaced: !info.progressive,
        units,
        segments,
        headers,
    })
}

/// Two fields are one unit when they are neighbours of opposite parity, with the same
/// temporal_reference, no sequence or GOP header between them and types that can belong to one frame (the second field of an I picture
/// may be P). Anything else stands alone, so a cut file never pairs fields of different frames.
fn pairs(first: &Pic, second: &Pic) -> bool {
    let opposite = matches!((first.structure, second.structure), (1, 2) | (2, 1));
    let types = match first.kind {
        PictureType::I => matches!(second.kind, PictureType::I | PictureType::P),
        k => k == second.kind,
    };
    // Both fields of a frame carry one temporal_reference. Comparing it keeps one lost field
    // from pairing every later field with the wrong frame; a damaged value splits one frame.
    let same_frame = first.temporal_reference == second.temporal_reference;
    opposite && types && same_frame && !second.after_header
}

fn build_units(pics: &[Pic], stream_end: usize) -> Result<Vec<AccessUnit>, VideoError> {
    // (first picture, kind) of each unit.
    let mut firsts: Vec<&Pic> = Vec::new();
    let mut i = 0;
    while i < pics.len() {
        firsts.push(&pics[i]);
        i += if i + 1 < pics.len() && pairs(&pics[i], &pics[i + 1]) {
            2
        } else {
            1
        };
    }
    let count = u32::try_from(firsts.len())
        .map_err(|_| VideoError::Unsupported("more than 2^32 pictures".into()))?;

    // Display order from decode order and picture types: a reference picture shows after the B
    // pictures decoded behind it, and before the next reference. This does not read
    // temporal_reference, which wraps and which damaged or joined files get wrong.
    let mut display = vec![0u32; firsts.len()];
    let mut next = 0u32;
    let mut held: Option<usize> = None;
    for (n, p) in firsts.iter().enumerate() {
        if p.kind == PictureType::B {
            display[n] = next;
            next += 1;
        } else if let Some(h) = held.replace(n) {
            display[h] = next;
            next += 1;
        }
    }
    if let Some(h) = held {
        display[h] = next;
    }
    debug_assert_eq!(next + u32::from(held.is_some()), count);

    Ok(firsts
        .iter()
        .enumerate()
        .map(|(n, p)| {
            let end = firsts.get(n + 1).map_or(stream_end, |q| q.start);
            AccessUnit {
                offset: p.start,
                len: end.saturating_sub(p.start),
                display_index: display[n],
                keyframe: p.kind == PictureType::I,
                reference: p.kind != PictureType::B,
            }
        })
        .collect())
}
