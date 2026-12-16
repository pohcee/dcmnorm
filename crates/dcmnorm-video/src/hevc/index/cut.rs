//! What an HEVC segment needs of the stream before it, for `VideoIndex::cut`.
//!
//! That is its parameter sets and no more. No segment needs the pictures of another: whatever a CRA or
//! BLA picture leaves to the pictures before it are the RASL pictures, and those are shown before
//! it, so the segment in front runs on through them.

use std::collections::BTreeSet;
use std::ops::Range;

use super::{NalAt, SetsInForce, StreamState};
use crate::cut::Joined;
use crate::nal::find_start_code;

impl StreamState {
    /// The parts of `stream` that it takes to decode the pictures whose bytes are `pictures`, and
    /// what is known of those, with each position as it is in the parts.
    pub(crate) fn cut(&self, stream: &[u8], pictures: &Range<usize>) -> (Joined, StreamState) {
        // Without `..`, here and below: a field added later must not be forgotten.
        let StreamState {
            sets,
            hidden,
            gaps,
            first_shown,
            last_slice,
            coded,
            left_out,
            trailer,
        } = self;
        // Those that start there and the last before.
        let first = sets.partition_point(|s| s.at < pictures.start);
        let end = sets.partition_point(|s| s.at < pictures.end);
        let sets = &sets[first.saturating_sub(1).min(end)..end];

        // One pair of sets mostly serves the whole segment, and pictures may take turns with others.
        let before = sets.iter().flat_map(|s| [s.sps, s.pps]);
        let before: BTreeSet<usize> = before.filter(|&at| at < pictures.start).collect();
        let sets_before = before.into_iter().filter_map(|at| {
            let nal = NalAt::set_at(stream, at)?;
            // With its start code, which may have three zeros.
            let (start, _) = find_start_code(stream, at)?;
            Some(at..start + nal.bytes.len())
        });
        let parts = sets_before.chain([pictures.clone()]).collect();
        let joined = Joined::new(parts, stream.len());

        // Of what lies before only that counts.
        let moved = |at: usize| match at < pictures.start {
            true => 0,
            false => joined.moved(at),
        };
        let within = |list: &[usize]| -> Vec<usize> {
            let first = list.partition_point(|&at| at < pictures.start);
            let end = list.partition_point(|&at| at < pictures.end);
            list[first..end.max(first)]
                .iter()
                .map(|&at| moved(at))
                .collect()
        };
        let state = StreamState {
            sets: sets
                .iter()
                .map(|set| {
                    let SetsInForce {
                        at,
                        sps,
                        pps,
                        doubtful,
                    } = *set;
                    SetsInForce {
                        at: moved(at),
                        sps: joined.moved(sps),
                        pps: joined.moved(pps),
                        doubtful,
                    }
                })
                .collect(),
            hidden: within(hidden),
            gaps: within(gaps),
            first_shown: moved(*first_shown),
            // Behind the parts, where no slice is, if it isn't among them.
            last_slice: moved(*last_slice),
            coded: *coded,
            // These are about the whole stream, and nothing that decodes asks for them.
            left_out: *left_out,
            trailer: *trailer,
        };
        (joined, state)
    }
}
