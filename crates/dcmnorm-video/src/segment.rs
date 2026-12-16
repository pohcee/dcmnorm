//! Segment planning. Knows nothing about codecs: it works from the access units alone, so H.264
//! and HEVC can reuse it.

use std::ops::Range;

use serde::{Deserialize, Serialize};

/// One coded picture (or the two fields of one frame) and where its bytes are.
///
/// Units are in decode (stream) order. `offset` and `len` cover the picture's own data plus the
/// sequence, GOP and extension headers directly in front of it, so the bytes of a run of units
/// can be decoded on their own once the stream's sequence header is known. The bytes of unit `n`
/// end where unit `n + 1` begins.
///
/// A segment's bytes may hold no sequence header at all (it is only repeated when the encoder
/// chose to). The one in force is the latest before the segment, not the first of the stream:
/// a repeat can change the quantiser matrices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessUnit {
    pub offset: usize,
    pub len: usize,
    /// Position in display order over the whole stream: 0-based, unique and contiguous.
    pub display_index: u32,
    /// What is shown from here on decodes without the units before it. For MPEG-2 that is any I
    /// picture. For H.264 it is an IDR picture, or one of I slices that a recovery point message
    /// calls an exact one: behind any other, pictures may still use references from before it.
    pub keyframe: bool,
    /// Later pictures may predict from it.
    pub reference: bool,
    /// Its header is lost or unreadable, so nobody knows its type: it is no keyframe, it may be a
    /// reference, and it decodes to a damaged frame.
    pub(crate) headless: bool,
    /// Whether the earlier and the later of the two last reference pictures before it may not be
    /// the ones it was made from, because the stream shows that a picture is missing.
    pub(crate) lost_references: [bool; 2],
}

impl AccessUnit {
    /// Only for the tests of the index, which cannot see the field.
    #[doc(hidden)]
    pub fn is_headless(&self) -> bool {
        self.headless
    }

    /// As [`is_headless`](Self::is_headless): whether either reference may be another one.
    #[doc(hidden)]
    pub fn lost_references(&self) -> bool {
        self.lost_references != [false; 2]
    }
}

/// A run of units that decodes without the units before it.
///
/// `units` is in decode order and may overlap the next segment's: pictures shown before an open
/// GOP's keyframe are decoded after it, so they are the previous segment's frames, and its units
/// run on through that keyframe and them. The next segment decodes the keyframe again and skips
/// them. `frames` (display order) never overlap and together cover every frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    pub units: Range<u32>,
    pub frames: Range<u32>,
}

/// Splits `units` into segments. `display_index` must be a permutation of `0..units.len()`.
///
/// A segment starts at every keyframe that is shown after all units before it, which in a legal
/// stream is every one. The first starts at unit 0 whatever that unit is, so a stream that does not
/// begin with a keyframe, or has none, is still fully covered.
pub(crate) fn plan(units: &[AccessUnit]) -> Vec<Segment> {
    let Ok(count) = u32::try_from(units.len()) else {
        return Vec::new();
    };
    if count == 0 {
        return Vec::new();
    }
    // The unit that shows frame d, to find the last-decoded unit of a run of frames.
    let mut unit_of_frame = vec![u32::MAX; units.len()];
    for (i, u) in units.iter().enumerate() {
        if let Some(slot) = unit_of_frame.get_mut(u.display_index as usize) {
            *slot = i as u32;
        }
    }

    // Segment starts: unit 0, then every other keyframe that shows after all units before it. One
    // that does not is against the standards, but a hostile stream may have it; a segment from
    // there would lack frames.
    let mut starts: Vec<u32> = vec![0];
    let mut latest = units[0].display_index;
    for (i, u) in units.iter().enumerate().skip(1) {
        if u.keyframe && u.display_index > latest {
            starts.push(i as u32);
        }
        latest = latest.max(u.display_index);
    }

    let mut segments = Vec::with_capacity(starts.len());
    for (k, &first_unit) in starts.iter().enumerate() {
        let frames_start = if k == 0 {
            0
        } else {
            units[first_unit as usize].display_index
        };
        let (frames_end, next_start) = match starts.get(k + 1) {
            Some(&next) => (units[next as usize].display_index, next),
            None => (count, count),
        };
        // Run on through every unit that shows one of this segment's frames.
        let last = unit_of_frame[frames_start as usize..frames_end as usize]
            .iter()
            .filter(|&&u| u != u32::MAX)
            .max()
            .map_or(first_unit, |&u| u);
        let units_end = (last + 1).max(next_start).max(first_unit + 1);
        segments.push(Segment {
            units: first_unit..units_end.min(count),
            frames: frames_start..frames_end,
        });
    }
    segments
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds units from (display_index, keyframe) in decode order.
    fn units(spec: &[(u32, bool)]) -> Vec<AccessUnit> {
        spec.iter()
            .enumerate()
            .map(|(i, &(display_index, keyframe))| AccessUnit {
                offset: i * 10,
                len: 10,
                display_index,
                keyframe,
                reference: keyframe,
                headless: false,
                lost_references: [false; 2],
            })
            .collect()
    }

    fn check_cover(segments: &[Segment], n: u32) {
        let mut next = 0;
        for s in segments {
            assert_eq!(s.frames.start, next, "frames must join up: {segments:?}");
            assert!(s.frames.end > s.frames.start);
            next = s.frames.end;
        }
        assert_eq!(next, n);
    }

    #[test]
    fn closed_gops_do_not_overlap() {
        // I P | I P : decode order equals display order.
        let u = units(&[(0, true), (1, false), (2, true), (3, false)]);
        let s = plan(&u);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].units, 0..2);
        assert_eq!(s[1].units, 2..4);
        check_cover(&s, 4);
    }

    #[test]
    fn open_gop_leading_pictures_belong_to_the_previous_segment() {
        // Decode: I0 P3 B1 B2 | I6 B4 B5 P9 B7 B8   (display in the pairs)
        let u = units(&[
            (0, true),
            (3, false),
            (1, false),
            (2, false),
            (6, true),
            (4, false),
            (5, false),
            (9, false),
            (7, false),
            (8, false),
        ]);
        let s = plan(&u);
        assert_eq!(s.len(), 2);
        // First segment: frames 0..6, units run through I6 and its two leading B pictures.
        assert_eq!(s[0].frames, 0..6);
        assert_eq!(s[0].units, 0..7);
        assert_eq!(s[1].frames, 6..10);
        assert_eq!(s[1].units, 4..10);
        check_cover(&s, 10);
    }

    #[test]
    fn several_open_gops_in_a_row() {
        // Each GOP: K B B (K decodes first, the Bs show before it), three GOPs.
        // display: K0 shows at 2 (Bs 0,1), K1 at 5 (Bs 3,4), K2 at 8 (Bs 6,7)
        let u = units(&[
            (2, true),
            (0, false),
            (1, false),
            (5, true),
            (3, false),
            (4, false),
            (8, true),
            (6, false),
            (7, false),
        ]);
        let s = plan(&u);
        assert_eq!(s.len(), 3);
        assert_eq!(s[0].frames, 0..5);
        assert_eq!(s[0].units, 0..6);
        assert_eq!(s[1].frames, 5..8);
        assert_eq!(s[1].units, 3..9);
        assert_eq!(s[2].frames, 8..9);
        assert_eq!(s[2].units, 6..9);
        check_cover(&s, 9);
    }

    #[test]
    fn a_single_keyframe_is_one_segment() {
        let u = units(&[(0, true), (2, false), (1, false), (3, false)]);
        let s = plan(&u);
        assert_eq!(
            s,
            vec![Segment {
                units: 0..4,
                frames: 0..4
            }]
        );
    }

    #[test]
    fn no_keyframe_at_all_is_one_segment() {
        let u = units(&[(1, false), (0, false), (2, false)]);
        let s = plan(&u);
        assert_eq!(
            s,
            vec![Segment {
                units: 0..3,
                frames: 0..3
            }]
        );
    }

    #[test]
    fn a_stream_that_starts_mid_gop_gets_a_leading_segment() {
        let u = units(&[(0, false), (1, false), (2, true), (3, false)]);
        let s = plan(&u);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].units, 0..2);
        assert_eq!(s[0].frames, 0..2);
        assert_eq!(s[1].units, 2..4);
        check_cover(&s, 4);
    }

    #[test]
    fn an_open_start_keeps_its_leading_pictures_in_the_first_segment() {
        // I B B P : the Bs show before the I that opens the stream.
        let u = units(&[(2, true), (0, false), (1, false), (3, false)]);
        let s = plan(&u);
        assert_eq!(
            s,
            vec![Segment {
                units: 0..4,
                frames: 0..4
            }]
        );
    }

    /// Not legal, but a stream can say so.
    #[test]
    fn a_keyframe_shown_before_the_previous_one_starts_no_segment() {
        // I0 I4 I2 P1 P3 P5 P6
        let u = units(&[
            (0, true),
            (4, true),
            (2, true),
            (1, false),
            (3, false),
            (5, false),
            (6, false),
        ]);
        let s = plan(&u);
        check_cover(&s, 7);
        check_units(&s, &u);

        // Every order of five frames, with every choice of keyframes.
        for code in 0..3125u32 {
            let order: Vec<u32> = (0..5).map(|i| code / 5u32.pow(i) % 5).collect();
            if (0..5).any(|d| !order.contains(&d)) {
                continue;
            }
            for keys in 0..32 {
                let spec: Vec<_> = (0..5).map(|i| (order[i], keys >> i & 1 == 1)).collect();
                let u = units(&spec);
                let s = plan(&u);
                check_cover(&s, 5);
                check_units(&s, &u);
            }
        }
    }

    /// Each segment's units hold those of all its frames, and start with a keyframe or the stream.
    fn check_units(segments: &[Segment], units: &[AccessUnit]) {
        for s in segments {
            assert!(s.units.start == 0 || units[s.units.start as usize].keyframe);
            for (i, u) in units.iter().enumerate() {
                if s.frames.contains(&u.display_index) {
                    assert!(s.units.contains(&(i as u32)), "{s:?} without unit {i}");
                }
            }
        }
    }

    #[test]
    fn empty_input_has_no_segments() {
        assert!(plan(&[]).is_empty());
    }
}
