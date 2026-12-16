//! MPEG-2 video (ISO/IEC 13818-2).

mod cut;
mod decode;
mod encode;
mod headers;
mod idct;
mod lost;
mod motion;
mod vlc;

pub(crate) use cut::cut;
pub(crate) use decode::SegmentDecoder;
#[doc(hidden)]
pub use encode::encode_with_reconstruction;
pub use encode::{encode, nearest_frame_rate, Mpeg2Config, DEFAULT_QUANTISER};

use decode::check_units;
use headers::{
    extension_id, frame_rate, is_matrix_ext_in_disguise, matrix_ext_has_rest, may_hide_matrix_ext,
    parse_display_ext, parse_group, parse_picture, parse_picture_coding, parse_quant_matrix_ext,
    parse_sequence, parse_sequence_ext, parse_temporal_reference, sequence_has_rest, PictureType,
    Sequence, SequenceExt, StartCodes, TimeCode, EXTENSION, FIRST_SLICE, GROUP, LAST_SLICE,
    PICTURE, SEQUENCE, SEQUENCE_END, USER_DATA,
};

use serde::{Deserialize, Serialize};

use crate::segment::{plan, AccessUnit};
use crate::{
    ChromaFormat, ColorInfo, Headers, Limits, Rational, VideoCodec, VideoError, VideoIndex,
};
use lost::{lost_references, Missing};

/// What the first sequence header (and its extension) says about the stream.
struct Info {
    width: u32,
    height: u32,
    chroma: u32,
    progressive: bool,
    low_delay: bool,
    rate: Option<Rational>,
    /// The frame rate before the sequence extension scales it.
    base_rate: Option<Rational>,
}

/// Which headers are in force for the slices after `at`, until the next entry. A picture's headers
/// can lie far before it, so the index lists them once and the decoder never searches backwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HeadersInForce {
    /// Position of the header that made the change.
    at: usize,
    /// Position of the latest readable sequence header, and of its extension if it has one.
    sequence: usize,
    sequence_ext: Option<usize>,
    /// Of the intra matrix and the non-intra matrix.
    matrices: [MatrixSource; 2],
    /// Joined recordings can differ in it.
    color: ColorInfo,
}

/// What an MPEG-2 stream holds besides its pictures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StreamHeaders {
    /// In stream order: where the headers that pictures depend on are.
    in_force: Vec<HeadersInForce>,
    /// Position of the last unit. Something that is no video may follow its last slice.
    last_unit: usize,
}

/// The colour of the pictures in a unit: that of the headers in force where its first picture
/// header is. Headers behind the last picture are in the unit but belong to what comes after.
fn color_of(headers: &[HeadersInForce], stream: &[u8], unit: &AccessUnit) -> ColorInfo {
    let end = unit.offset.saturating_add(unit.len);
    let unit_bytes = stream
        .get(unit.offset..end.min(stream.len()))
        .unwrap_or(&[]);
    // The first picture header that reads: one that does not is no picture, and a sequence header
    // between it and the next is in force for that one.
    let mut codes = StartCodes::new(unit_bytes).peekable();
    let mut picture = None;
    while let Some((at, code)) = codes.next() {
        let to = codes.peek().map_or(unit_bytes.len(), |&(next, _)| next);
        let body = unit_bytes.get(at + 4..to).unwrap_or(&[]);
        if code == PICTURE && parse_picture(body).is_some() {
            picture = Some(unit.offset + at);
            break;
        }
    }
    // A unit with no readable picture header is not decoded; its colour is the old guess.
    let before = picture.unwrap_or(end);
    let i = headers.partition_point(|h| h.at < before);
    let last = i.checked_sub(1).and_then(|i| headers.get(i));
    last.map_or_else(ColorInfo::default, |h| h.color)
}

/// Where a quantiser matrix in force comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum MatrixSource {
    /// The sequence header: its own matrix, or the default one.
    Sequence,
    /// The quant matrix extension at this position.
    Extension(usize),
    /// A header that may have changed it cannot be read.
    Unknown,
}

/// Notes that from `at` on the matrices marked in `which` come from `source`, under the same
/// sequence header.
fn change_matrices(
    headers: &mut Vec<HeadersInForce>,
    at: usize,
    which: [bool; 2],
    source: MatrixSource,
) {
    let Some(&last) = headers.last() else {
        return;
    };
    let mut now = HeadersInForce { at, ..last };
    for (matrix, _) in now.matrices.iter_mut().zip(which).filter(|(_, w)| *w) {
        *matrix = source;
    }
    headers.push(now);
}

/// Makes the matrices unknown at every position in `gaps` (ascending), until a header sets them:
/// what is missing there may have set others.
fn forget_matrices(headers: &mut Vec<HeadersInForce>, gaps: &[usize]) {
    let mut gaps = gaps.iter().copied().peekable();
    let mut lost = [false; 2];
    let mut result: Vec<HeadersInForce> = Vec::with_capacity(headers.len() + gaps.len());
    for header in headers.drain(..).map(Some).chain([None]) {
        while let Some(at) = gaps.next_if(|&at| header.is_none_or(|h| at <= h.at)) {
            lost = [true; 2];
            change_matrices(&mut result, at, lost, MatrixSource::Unknown);
        }
        let Some(mut header) = header else {
            break;
        };
        for (matrix, lost) in header.matrices.iter_mut().zip(&mut lost) {
            let set_here = match *matrix {
                MatrixSource::Sequence => header.sequence == header.at,
                MatrixSource::Extension(at) => at == header.at,
                MatrixSource::Unknown => true,
            };
            *lost &= !set_here;
            if *lost {
                *matrix = MatrixSource::Unknown;
            }
        }
        result.push(header);
    }
    *headers = result;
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
    /// What came before is not what it was made after: a GOP header says so, or the sequence ended.
    broken_link: bool,
    /// The GOP header right before it says that the GOP is closed.
    closed_gop: bool,
    /// That of the GOP header right before it.
    time_code: Option<TimeCode>,
    /// How many fields it is shown for beyond the two of a frame (repeat_first_field).
    extra_fields: u32,
    /// Its slices go back up, so some are those of a picture that lost its header.
    overfull: bool,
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
#[derive(Clone, Copy, PartialEq)]
enum After {
    Other,
    Sequence,
    Picture,
    /// A picture's header and its coding extension, or the latter alone when the header is lost.
    PictureCoding,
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
    let ext = ext.ok_or_else(|| VideoError::WrongCodec("MPEG-1 video, not MPEG-2".into()))?;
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
        low_delay: ext.low_delay,
        rate: frame_rate(seq.frame_rate_code, ext.rate_n, ext.rate_d),
        base_rate: frame_rate(seq.frame_rate_code, 0, 0),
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
    // What the sequence says about its colour so far; the header that begins another starts afresh.
    let mut color = ColorInfo::default();
    let mut new_sequence = false;
    let mut pics: Vec<Pic> = Vec::new();
    // A sequence header waits for the start code after it, which must be its extension.
    let mut open_seq: Option<(usize, Sequence)> = None;
    let mut headers: Vec<HeadersInForce> = Vec::new();
    // Whether pictures may change the matrices: one at least does.
    let mut matrices_change = false;
    // A picture header read but not yet given its structure, which the next start code tells.
    let mut open_pic: Option<Pic> = None;
    // A picture whose header is lost or cannot be read; it counts once a slice follows.
    let mut headless: Option<Pic> = None;
    let mut gop = 0u32;
    // Start of the sequence or GOP header that begins the next picture's unit.
    let mut pending: Option<usize> = None;
    let mut sequence_end: Option<usize> = None;
    let mut broken_link = false;
    let mut closed_gop = false;
    let mut time_code: Option<TimeCode> = None;
    // The row of the last slice since the last picture header.
    let mut last_row = 0;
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
            let finished = finish_sequence(&mut info, &seq, following, limits);
            if finished.is_err() && !pics.is_empty() {
                // Of the bytes behind the last picture, which may be no video, some can look like a
                // header. It describes no picture.
                let mut left = StartCodes::new(stream.get(pos..).unwrap_or(&[]));
                if !left.any(|(_, code)| code == PICTURE || is_slice(code)) {
                    break;
                }
            }
            if finished? {
                let has_rest = stream
                    .get(at + 4..pos)
                    .is_some_and(|body| sequence_has_rest(body, &seq.matrices));
                let source = if has_rest {
                    MatrixSource::Unknown
                } else {
                    MatrixSource::Sequence
                };
                if std::mem::take(&mut new_sequence) {
                    color = ColorInfo::default();
                }
                headers.push(HeadersInForce {
                    at,
                    color,
                    sequence: at,
                    sequence_ext: (is_ext && extension_id(body) == Some(1)).then_some(pos),
                    matrices: [source; 2],
                });
            } else {
                change_matrices(&mut headers, at, [true; 2], MatrixSource::Unknown);
            }
        }
        if let Some(mut pic) = open_pic.take() {
            if let Some(coding) = is_ext.then(|| parse_picture_coding(body)).flatten() {
                pic.structure = coding.structure;
                let progressive = info.as_ref().is_some_and(|i| i.progressive);
                pic.extra_fields = match (coding.repeat_first_field, progressive) {
                    (false, _) => 0,
                    (true, false) => 1,
                    // Whole frames: shown twice or three times.
                    (true, true) => 2 + 2 * u32::from(coding.top_field_first),
                };
            }
            pics.push(pic);
        }
        let in_picture = if code == PICTURE {
            // The matrix comes after the coding extension, so if that follows, nothing is hidden.
            let next = codes.peek().filter(|&&(_, c)| c == EXTENSION);
            next.and_then(|&(p, _)| extension_id(stream.get(p + 4..)?)) != Some(8)
        } else {
            matches!(after, After::Picture | After::PictureCoding) && !is_slice(code)
        };
        // An ordinary slice can read as a matrix extension. But that comes after a picture's headers
        // and in front of its first slice, where no slice of another row belongs.
        let next = codes.peek().map(|&(_, c)| c);
        let no_slice = !is_slice(code)
            || matches!(after, After::Picture | After::PictureCoding)
                && code != FIRST_SLICE
                && matches!(next, Some(FIRST_SLICE | EXTENSION | USER_DATA));
        if in_picture && may_hide_matrix_ext(code, body)
            || no_slice && is_matrix_ext_in_disguise(code, body)
        {
            change_matrices(&mut headers, pos, [true; 2], MatrixSource::Unknown);
        }

        match code {
            SEQUENCE => {
                pending.get_or_insert(pos);
                headless = None;
                open_seq = parse_sequence(body).map(|seq| (pos, seq));
                if open_seq.is_none() {
                    change_matrices(&mut headers, pos, [true; 2], MatrixSource::Unknown);
                }
            }
            GROUP => {
                pending.get_or_insert(pos);
                headless = None;
                gop = gop.wrapping_add(1);
                let group = parse_group(body);
                broken_link |= group.is_some_and(|g| g.broken_link);
                closed_gop = group.is_some_and(|g| g.closed);
                time_code = group.and_then(|g| g.time_code);
            }
            EXTENSION => match extension_id(body) {
                // A sequence extension on its own: the header before it is lost.
                Some(1) if after == After::Other => {
                    change_matrices(&mut headers, pos, [true; 2], MatrixSource::Unknown)
                }
                Some(2) if after == After::Sequence => {
                    if let (Some(named), Some(&last)) = (parse_display_ext(body), headers.last()) {
                        color = named;
                        headers.push(HeadersInForce {
                            at: pos,
                            color,
                            ..last
                        });
                    }
                }
                // Also where none belongs: a whole one means that the header before it is lost.
                Some(3) => {
                    let (loaded, source) = match parse_quant_matrix_ext(body) {
                        Some(m) if !matrix_ext_has_rest(body) => {
                            let loaded = m.map(|m| m.is_some());
                            matrices_change |= loaded != [false; 2];
                            (loaded, MatrixSource::Extension(pos))
                        }
                        _ => ([true; 2], MatrixSource::Unknown),
                    };
                    change_matrices(&mut headers, pos, loaded, source);
                }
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
                        after = After::PictureCoding;
                    }
                }
                Some(5) if after == After::Sequence => {
                    return Err(VideoError::Unsupported(
                        "MPEG-2 scalable video (sequence scalable extension)".into(),
                    ))
                }
                Some(9) if after == After::PictureCoding => {
                    return Err(VideoError::Unsupported(
                        "MPEG-2 scalable video (spatial scalability)".into(),
                    ))
                }
                Some(10) if after == After::PictureCoding => {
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
                last_row = 0;
                // The first picture behind a GOP header is never a B picture, so there the type
                // must be damaged.
                let after_gop = pics.last().is_some_and(|p| p.gop != gop);
                let header =
                    parse_picture(body).filter(|h| !(after_gop && h.kind == PictureType::B));
                if let Some(h) = header {
                    open_pic = Some(Pic {
                        start,
                        kind: Some(h.kind),
                        temporal_reference: Some(h.temporal_reference),
                        gop,
                        structure: 3,
                        after_header: pending.is_some(),
                        broken_link: std::mem::take(&mut broken_link),
                        closed_gop: std::mem::take(&mut closed_gop),
                        time_code: time_code.take(),
                        extra_fields: 0,
                        overfull: false,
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
                let row = slice_row(code, body, info.as_ref().is_some_and(|i| i.height > 2800));
                if let Some(pic) = headless.take() {
                    pics.push(pic);
                    closed_gop = false;
                    time_code = None;
                    pending = None;
                    sequence_end = None;
                } else if let Some(start) = pending {
                    // Behind a sequence or GOP header. One slice alone can be a damaged start
                    // code of some header, so it takes another one, or a coding extension.
                    headless = Some(headless_pic(start, None, gop, true));
                } else if let Some(pic) = pics.last_mut() {
                    pic.overfull |= row < last_row;
                }
                last_row = row;
            }
            SEQUENCE_END => {
                sequence_end = Some(pos);
                broken_link = true;
                new_sequence = true;
            }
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
    pics.extend(open_pic);
    if let Some((_, seq)) = open_seq.filter(|_| pics.is_empty()) {
        finish_sequence(&mut info, &seq, Following::Nothing, limits)?;
    }

    let info = info.ok_or_else(|| VideoError::NotVideo("no MPEG-2 sequence header".into()))?;
    if pics.is_empty() {
        return Err(VideoError::NotVideo("the stream holds no pictures".into()));
    }

    let stream_end = sequence_end.unwrap_or(stream.len());
    let (units, missing) = build_units(&pics, stream_end, &info)?;
    let segments = plan(&units);
    let last_unit = units.last().map_or(0, |unit| unit.offset);
    let mut index = VideoIndex {
        codec: VideoCodec::Mpeg2,
        width: info.width,
        height: info.height,
        frame_rate: info.rate,
        color: color_of(&headers, stream, &units[0]),
        interlaced: !info.progressive,
        bit_depth: 8,
        chroma: ChromaFormat::Yuv420,
        units,
        segments,
        headers: Headers::Mpeg2(StreamHeaders {
            in_force: headers,
            last_unit,
        }),
    };
    if matrices_change {
        // Any gap may have held a matrix for the pictures behind it. The index looks for them all,
        // not the decoder, so that a frame does not depend on which others are decoded.
        let checked = check_units(stream, &index);
        let is_gap = |n: usize| {
            let leading = || {
                let behind = index.units[n + 1..].iter().zip(&checked[n + 1..]);
                behind.take_while(|(unit, _)| !unit.reference)
            };
            n > 0 && checked[n - 1].damaged
                || match missing[n] {
                    Missing::No => false,
                    Missing::Yes => true,
                    Missing::UnlessClosed => leading().any(|(_, b)| b.uses_earlier),
                }
        };
        let units = index.units.iter().enumerate();
        let gaps: Vec<usize> = units
            .filter(|&(n, _)| is_gap(n))
            .map(|(_, unit)| unit.offset)
            .collect();
        match &mut index.headers {
            Headers::Mpeg2(headers) => forget_matrices(&mut headers.in_force, &gaps),
            #[cfg(feature = "video-h264")]
            Headers::H264(_) => {}
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(_) => {}
        }
    }
    Ok(index)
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
        broken_link: false,
        closed_gop: false,
        time_code: None,
        extra_fields: 0,
        overfull: false,
    }
}

fn is_slice(code: u8) -> bool {
    (FIRST_SLICE..=LAST_SLICE).contains(&code)
}

/// The macroblock row of a slice, from its start code and, in `tall` pictures, its first bits.
fn slice_row(code: u8, body: &[u8], tall: bool) -> u32 {
    let more = body.first().filter(|_| tall).map_or(0, |b| b >> 5);
    (u32::from(more) << 7) + u32::from(code) - 1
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
/// one, a temporal_reference (10 bits, so it wraps) just below that of `last` in the same GOP
/// does.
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

/// The units, and whether pictures are missing in front of each.
fn build_units(
    pics: &[Pic],
    stream_end: usize,
    info: &Info,
) -> Result<(Vec<AccessUnit>, Vec<Missing>), VideoError> {
    // The first picture of each unit, and whether any of the unit's pictures is overfull.
    let mut firsts: Vec<&Pic> = Vec::new();
    let mut overfull = Vec::new();
    let mut i = 0;
    while i < pics.len() {
        let paired = i + 1 < pics.len() && pairs(&pics[i], &pics[i + 1]);
        firsts.push(&pics[i]);
        overfull.push(pics[i].overfull || paired && pics[i + 1].overfull);
        i += if paired { 2 } else { 1 };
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

    let rates = [info.base_rate, info.rate];
    let (lost, missing) = lost_references(&firsts, &overfull, info.low_delay, rates);
    let units = firsts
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
                lost_references: lost[n],
            }
        })
        .collect();
    Ok((units, missing))
}
