//! MPEG-2 video (ISO/IEC 13818-2).

mod decode;
mod headers;
mod idct;
mod vlc;

pub(crate) use decode::SegmentDecoder;

use headers::{
    extension_id, frame_rate, parse_display_ext, parse_picture, parse_picture_coding,
    parse_quant_matrix_ext, parse_sequence, parse_sequence_ext, parse_temporal_reference,
    PictureType, Sequence, SequenceExt, StartCodes, EXTENSION, FIRST_SLICE, GROUP, LAST_SLICE,
    PICTURE, SEQUENCE, SEQUENCE_END, USER_DATA,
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
    /// Position of the latest readable sequence header, and of its extension if it has one.
    sequence: usize,
    sequence_ext: Option<usize>,
    intra_matrix: IntraMatrix,
}

/// Where the intra matrix in force comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IntraMatrix {
    /// The sequence header: its own matrix, or the default one.
    Sequence,
    /// The quant matrix extension at this position.
    Extension(usize),
    /// A header that may have changed it cannot be read.
    Unknown,
}

/// Notes that from `at` on the intra matrix is another one, under the same sequence header.
fn change_matrix(headers: &mut Vec<HeadersInForce>, at: usize, intra_matrix: IntraMatrix) {
    if let Some(&last) = headers.last() {
        headers.push(HeadersInForce {
            at,
            intra_matrix,
            ..last
        });
    }
}

/// A coded picture, field or frame, before fields are paired.
struct Pic {
    /// Where its bytes start, including any sequence or GOP header in front of it.
    start: usize,
    /// `None` when its header is lost or unreadable.
    kind: Option<PictureType>,
    temporal_reference: Option<u32>,
    /// How many GOP headers came before it.
    gop: u32,
    /// 1 top field, 2 bottom field, 3 frame, 0 not known.
    structure: u32,
    /// A sequence or GOP header came right before: a new frame starts here.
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
    // A picture header read but not yet given its structure, which the next start code tells.
    let mut open_pic: Option<Pic> = None;
    // A picture whose header is lost or cannot be read; it counts once a slice follows.
    let mut headless: Option<Pic> = None;
    let mut gop = 0u32;
    // Start of the sequence or GOP header that begins the next picture's unit.
    let mut pending: Option<usize> = None;
    let mut sequence_end: Option<usize> = None;
    let mut after = After::Other;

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
                    sequence_ext: (is_ext && extension_id(body) == Some(1)).then_some(pos),
                    intra_matrix: IntraMatrix::Sequence,
                });
            } else {
                change_matrix(&mut headers, at, IntraMatrix::Unknown);
            }
        }
        if let Some(mut pic) = open_pic.take() {
            if let Some(coding) = is_ext.then(|| parse_picture_coding(body)).flatten() {
                pic.structure = coding.structure;
            }
            pics.push(pic);
        }

        match code {
            SEQUENCE => {
                pending.get_or_insert(pos);
                headless = None;
                open_seq = parse_sequence(body).map(|seq| (pos, seq));
                if open_seq.is_none() {
                    change_matrix(&mut headers, pos, IntraMatrix::Unknown);
                }
            }
            GROUP => {
                pending.get_or_insert(pos);
                headless = None;
                gop = gop.wrapping_add(1);
            }
            EXTENSION => match extension_id(body) {
                // A sequence extension on its own: the header before it is lost.
                Some(1) if after == After::Other => {
                    change_matrix(&mut headers, pos, IntraMatrix::Unknown)
                }
                Some(2) if color.is_none() && after == After::Sequence => {
                    color = parse_display_ext(body)
                }
                Some(3) if after == After::Picture => match parse_quant_matrix_ext(body) {
                    Some(Some(_)) => change_matrix(&mut headers, pos, IntraMatrix::Extension(pos)),
                    Some(None) => {}
                    None => change_matrix(&mut headers, pos, IntraMatrix::Unknown),
                },
                // A headless picture can still tell which field it is, so that fields pair up.
                Some(8) => {
                    if let Some(coding) = parse_picture_coding(body) {
                        if let (None, Some(start)) = (&headless, pending) {
                            headless = Some(headless_pic(start, None, gop, true));
                        }
                        let last = pics.last_mut().filter(|p| p.kind.is_none());
                        if let Some(pic) = headless.as_mut().or(last) {
                            pic.structure = coding.structure;
                        }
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
                let start = pending.unwrap_or(pos);
                if let Some(h) = parse_picture(body) {
                    open_pic = Some(Pic {
                        start,
                        kind: Some(h.kind),
                        temporal_reference: Some(h.temporal_reference),
                        gop,
                        structure: 3,
                        after_header: pending.is_some(),
                    });
                    headless = None;
                    pending = None;
                    sequence_end = None;
                } else {
                    // Too short or of a forbidden type.
                    let temporal_reference = parse_temporal_reference(body);
                    let after_header = pending.is_some();
                    headless = Some(headless_pic(start, temporal_reference, gop, after_header));
                }
            }
            // Slices that no readable picture header announced.
            FIRST_SLICE..=LAST_SLICE if info.is_some() => {
                if let Some(pic) = headless.take() {
                    pics.push(pic);
                    pending = None;
                    sequence_end = None;
                } else if let Some(start) = pending {
                    // Behind a sequence or GOP header. One slice alone can be a damaged start
                    // code of some header, so it takes another one, or a coding extension.
                    headless = Some(headless_pic(start, None, gop, true));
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
    pics.extend(open_pic);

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

/// A picture without a readable header.
fn headless_pic(
    start: usize,
    temporal_reference: Option<u32>,
    gop: u32,
    after_header: bool,
) -> Pic {
    Pic {
        start,
        kind: None,
        temporal_reference,
        gop,
        structure: 0,
        after_header,
    }
}

/// Two fields are one unit when they are neighbours of opposite parity, with the same
/// temporal_reference, no sequence or GOP header between them and types that can belong to one
/// frame (the second field of an I picture may be P). Anything else stands alone, so a cut file
/// never pairs fields of different frames. What a lost header does not tell counts as a match.
fn pairs(first: &Pic, second: &Pic) -> bool {
    let opposite = matches!((first.structure, second.structure), (1, 2) | (2, 1));
    let types = match (first.kind, second.kind) {
        (None, _) | (_, None) => true,
        (Some(PictureType::I), Some(k)) => k != PictureType::B,
        (first, second) => first == second,
    };
    // Both fields of a frame carry one temporal_reference. Comparing it keeps one lost field
    // from pairing every later field with the wrong frame; a damaged value splits one frame.
    let same_frame = match (first.temporal_reference, second.temporal_reference) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    };
    opposite && types && same_frame && !second.after_header
}

/// Whether a picture is shown before the reference picture last decoded. Its type says so; without
/// one, a temporal_reference (10 bits, so it wraps) just below that of `last` in the same GOP does.
fn shown_before(pic: &Pic, last: Option<&Pic>) -> bool {
    if pic.kind.is_some() {
        return pic.kind == Some(PictureType::B);
    }
    let Some(last) = last.filter(|last| last.gop == pic.gop) else {
        return false;
    };
    match (pic.temporal_reference, last.temporal_reference) {
        (Some(own), Some(last)) => (1..512).contains(&(last.wrapping_sub(own) & 1023)),
        _ => false,
    }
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
    // pictures decoded behind it, and before the next reference. This reads temporal_reference
    // only for want of a type, because it wraps and damaged or joined files get it wrong.
    let mut display = vec![0u32; firsts.len()];
    let mut next = 0u32;
    let mut held: Option<usize> = None;
    for (n, p) in firsts.iter().enumerate() {
        if shown_before(p, held.map(|h| firsts[h])) {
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
                keyframe: p.kind == Some(PictureType::I),
                reference: p.kind != Some(PictureType::B),
                headless: p.kind.is_none(),
            }
        })
        .collect())
}
