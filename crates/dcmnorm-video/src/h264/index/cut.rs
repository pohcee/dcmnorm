//! What an H.264 segment needs of the stream before it, for `VideoIndex::cut`.

use std::collections::BTreeSet;
use std::ops::Range;

use super::{NalAt, SetsInForce, StreamState};
use crate::cut::Joined;

impl StreamState {
    /// The parts of `stream` that it takes to decode the units `run`, whose bytes are `pictures`, and
    /// what is known of those units, with the first as unit 0 and each position as it is in the parts.
    pub(crate) fn cut(
        &self,
        stream: &[u8],
        run: &Range<u32>,
        pictures: &Range<usize>,
    ) -> (Joined, StreamState) {
        // Without `..`, here and in `append`: a field added later must not be forgotten.
        let StreamState {
            sets,
            starts,
            pictures: first_slices,
            last_slice,
            coded,
            long_terms,
            marks,
        } = self;
        // Those that start there and the last before.
        let first = sets.partition_point(|s| s.at < pictures.start);
        let end = sets.partition_point(|s| s.at < pictures.end);
        let sets = &sets[first.saturating_sub(1)..end];

        let used = sets.iter().flat_map(|s| [s.sps, s.pps]);
        // Each once, as one set mostly serves the whole segment.
        let before: BTreeSet<usize> = used.filter(|&at| at < pictures.start).collect();
        let before = before.into_iter().filter_map(|at| {
            // Without the zeros behind it.
            NalAt::find_set(stream, at).map(|nal| at..nal.end())
        });
        let parts = before.chain([pictures.clone()]).collect();
        let joined = Joined::new(parts, stream.len());

        // Of one from before only the order counts. One from behind moves to the end of the parts.
        let moved = |at| match at < pictures.start {
            true => 0,
            false => joined.moved(at),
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
            starts: of_units(starts, run, 0),
            // 0 stands for none, and stays.
            pictures: of_run(first_slices, run)
                .map(|of_unit| of_unit.map(moved))
                .collect(),
            last_slice: moved(*last_slice),
            coded: *coded,
            long_terms: *long_terms,
            marks: of_units(marks, run, 0),
        };
        (joined, state)
    }

    /// Adds another part of the stream: what `next` says of its units `run`, which become those from
    /// `first` on. Its bytes come behind the `before` bytes of the parts so far.
    pub(crate) fn append(
        &mut self,
        next: &StreamState,
        run: &Range<u32>,
        first: u32,
        before: usize,
    ) {
        let StreamState {
            sets,
            starts,
            pictures,
            last_slice,
            // That of the first one counts, and the decoder checks each parameter set against it.
            coded: _,
            long_terms,
            marks,
        } = next;
        let moved = |at: usize| before.saturating_add(at);
        self.sets.extend(sets.iter().map(|set| {
            let SetsInForce {
                at,
                sps,
                pps,
                doubtful,
            } = *set;
            SetsInForce {
                at: moved(at),
                sps: moved(sps),
                pps: moved(pps),
                doubtful,
            }
        }));
        self.starts.extend(of_units(starts, run, first));
        let pictures = of_run(pictures, run).map(|of_unit| {
            of_unit.map(|at| match at {
                0 => 0,
                at => moved(at),
            })
        });
        self.pictures.extend(pictures);
        // At the end of its parts if the slice isn't in them. Otherwise `next` can only have the
        // same one again, in a unit that both hold.
        if self.last_slice >= before {
            self.last_slice = moved(*last_slice);
        }
        self.long_terms |= long_terms;
        self.marks.extend(of_units(marks, run, first));
    }

    /// Whether unit `unit`, with which a segment starts, depends on nothing before it, whatever the
    /// stream promises.
    pub(crate) fn is_safe_start(&self, unit: u32) -> bool {
        self.held_before(unit).is_none()
    }
}

/// The entries for the units `run` of `list`, which has one for each unit.
fn of_run<'a, T: Copy>(list: &'a [T], run: &Range<u32>) -> impl Iterator<Item = T> + 'a {
    let count = run.end.saturating_sub(run.start) as usize;
    list.iter().skip(run.start as usize).take(count).copied()
}

/// The entries of `list`, which is in the order of its units, for the units `run`. They become those
/// from `first` on.
fn of_units<T: Clone>(list: &[(u32, T)], run: &Range<u32>, first: u32) -> Vec<(u32, T)> {
    let from = list.partition_point(|(n, _)| *n < run.start);
    let of_run = list[from..].iter().take_while(|(n, _)| *n < run.end);
    of_run
        .map(|(n, entry)| {
            (
                n.saturating_sub(run.start).saturating_add(first),
                entry.clone(),
            )
        })
        .collect()
}
