//! What an MPEG-2 segment needs of the headers before it, for `VideoIndex::cut`.

use std::ops::Range;

use super::{HeadersInForce, MatrixSource, StreamHeaders};
use crate::cut::Joined;

/// The most bytes that the parts we read of each header take, start code included: a sequence
/// header with both matrices, its extension, and a quant matrix extension with all four.
const SEQUENCE_BYTES: usize = 4 + 8 + 2 * 64;
const SEQUENCE_EXT_BYTES: usize = 4 + 6;
const MATRIX_EXT_BYTES: usize = 4 + 1 + 4 * 64;

/// The headers in force for the slices in `pictures`: those that start there and the last before.
fn in_force<'a>(headers: &'a [HeadersInForce], pictures: &Range<usize>) -> &'a [HeadersInForce] {
    let first = headers.partition_point(|h| h.at < pictures.start);
    let end = headers.partition_point(|h| h.at < pictures.end);
    &headers[first.saturating_sub(1)..end]
}

/// The parts of the stream that it takes to decode `pictures`, themselves included, and the headers
/// in force for them with each position as it is in those parts.
pub(crate) fn cut(
    headers: &StreamHeaders,
    pictures: &Range<usize>,
    stream_len: usize,
) -> (Joined, StreamHeaders) {
    // Without `..`, here and below: a field added later must not be forgotten.
    let StreamHeaders {
        in_force,
        last_unit,
    } = headers;
    let mut parts = header_parts(in_force, pictures);
    parts.push(pictures.clone());
    let joined = Joined::new(parts, stream_len);
    let headers = StreamHeaders {
        in_force: cut_headers(in_force, pictures, |at| joined.moved(at)),
        // At the end, where no unit is, if it isn't among them.
        last_unit: joined.moved(*last_unit),
    };
    (joined, headers)
}

/// Where the headers lie that the pictures in `pictures` depend on.
fn header_parts(headers: &[HeadersInForce], pictures: &Range<usize>) -> Vec<Range<usize>> {
    let mut parts = Vec::new();
    let mut add = |at: usize, len: usize| {
        let part = at..at.saturating_add(len);
        // One set of headers mostly serves the whole segment.
        if at < pictures.start && !parts.contains(&part) {
            parts.push(part);
        }
    };
    for header in in_force(headers, pictures) {
        add(header.sequence, SEQUENCE_BYTES);
        if let Some(at) = header.sequence_ext {
            add(at, SEQUENCE_EXT_BYTES);
        }
        for matrix in header.matrices {
            if let MatrixSource::Extension(at) = matrix {
                add(at, MATRIX_EXT_BYTES);
            }
        }
    }
    parts
}

/// The headers in force for `pictures`, with each position run through `moved`.
fn cut_headers(
    headers: &[HeadersInForce],
    pictures: &Range<usize>,
    moved: impl Fn(usize) -> usize,
) -> Vec<HeadersInForce> {
    let cut = |header: &HeadersInForce| {
        let HeadersInForce {
            at,
            sequence,
            sequence_ext,
            matrices,
            color,
        } = *header;
        HeadersInForce {
            // One from before may be a header of which nothing is taken; it only has to come first.
            at: match at < pictures.start {
                true => 0,
                false => moved(at),
            },
            sequence: moved(sequence),
            sequence_ext: sequence_ext.map(&moved),
            matrices: matrices.map(|matrix| match matrix {
                MatrixSource::Extension(at) => MatrixSource::Extension(moved(at)),
                MatrixSource::Sequence => MatrixSource::Sequence,
                MatrixSource::Unknown => MatrixSource::Unknown,
            }),
            color,
        }
    };
    in_force(headers, pictures).iter().map(cut).collect()
}
