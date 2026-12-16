//! Looks for reference pictures that are missing from a stream, by what its headers count.
//!
//! What shows it, and what is then in doubt: the earlier and the later of the two reference
//! pictures that the frames from there on may use, until other ones take their places. "Break" is a
//! broken link, the end of a sequence, or a time code that jumps. "Gap" is whether pictures count
//! as missing right there, which also puts the quantiser matrices in doubt ([`Missing`]).
//!
//! | In the stream | References in doubt | Gap |
//! |---|---|---|
//! | A picture whose header is unreadable | both | no |
//! | A P picture whose number leaves room for frames that do not follow | both | yes |
//! | The same at the end of a recording, when the step is not longer than usual | later, for what follows | no |
//! | A P picture right behind a GOP header or a break | both | yes, unless a broken link says so |
//! | A B picture whose number is not between those of its references | both | yes |
//! | An I picture whose first B picture is not the next number | earlier | yes |
//! | An I picture behind a break | earlier | if B pictures follow: yes, or for a closed GOP only if they use it |
//! | Slices that go back up: the next picture has lost its header | both, for what follows | yes, behind it |

use super::headers::{PictureType, TimeCode};
use super::Pic;
use crate::Rational;

/// How many frames `to` is shown after `from`, by their temporal references (10 bits, so they
/// wrap). `STEP_BACK` or more means before it.
fn distance(from: u32, to: u32) -> u32 {
    to.wrapping_sub(from) & 1023
}
const STEP_BACK: u32 = 512;

/// The frames of a stream, each by its first picture, in decode order.
struct Frames<'a> {
    pics: &'a [&'a Pic],
    /// Whether temporal references say anything: some streams have zero in all of them.
    numbered: bool,
    /// The stream has GOP headers.
    grouped: bool,
}

impl Frames<'_> {
    fn number(&self, n: usize) -> Option<u32> {
        self.pics[n].temporal_reference.filter(|_| self.numbered)
    }

    /// The number of the B picture right behind frame `n`, if that is one.
    fn b_after(&self, n: usize) -> Option<u32> {
        let next = self.pics.get(n + 1)?;
        (next.kind == Some(PictureType::B)).then(|| self.number(n + 1))?
    }

    /// Whether a GOP header comes before frame `n`.
    fn new_gop(&self, n: usize) -> bool {
        self.pics[n].gop != n.checked_sub(1).map_or(0, |before| self.pics[before].gop)
    }

    /// The distance from each reference picture to the P picture after it, if that is always the
    /// same, going by those whose B pictures are all there. Then a gap no longer than this has no
    /// room for a lost reference picture. The last one of a recording does not count, as it stops
    /// wherever the recording does: at the end of the stream or before a frame in `breaks`.
    fn step(&self, breaks: &[bool]) -> Option<u32> {
        let mut usual: Option<u32> = None;
        let mut last: Option<u32> = None;
        let mut step: Option<u32> = None;
        for (n, pic) in self.pics.iter().enumerate() {
            if pic.kind == Some(PictureType::B) {
                continue;
            }
            // That of the reference picture before this one.
            if let Some(step) = step.filter(|_| !breaks[n]) {
                if *usual.get_or_insert(step) != step {
                    return None;
                }
            }
            let own = self.number(n);
            step = None;
            if pic.kind == Some(PictureType::P) && !self.new_gop(n) {
                let first = last.map(|last| (last + 1) & 1023);
                let whole = |&s: &u32| s == 1 || s < STEP_BACK && self.b_after(n) == first;
                step = last.zip(own).map(|(a, b)| distance(a, b)).filter(whole);
            }
            last = own;
        }
        usual
    }

    /// Finds the frames before which the time code of their GOP header jumps: it moves by another
    /// count than that of the frames in between, though it agrees in at least half of the stream.
    /// Where it seldom agrees, it counts something else or nothing. Encoders count in either of
    /// `rates`, so the one that more of the stream agrees with holds. Fewer jumps would not tell:
    /// a wrong rate also has codes that it cannot read and that show no jump.
    fn jumps(&self, rates: [Option<Rational>; 2]) -> Vec<usize> {
        let counted = rates.map(|rate| self.jumps_at(rate));
        let best = counted
            .into_iter()
            .max_by_key(|(agree, jumps)| (*agree, jumps.len()));
        let (agree, jumps) = best.unwrap_or_default();
        if agree == 0 || agree < jumps.len() {
            return Vec::new();
        }
        jumps
    }

    /// How many time codes agree with the frame count at `rate`, and the frames where one does not.
    fn jumps_at(&self, rate: Option<Rational>) -> (usize, Vec<usize>) {
        // Time codes count whole frames: 30 a second at 29.97.
        let rate = rate.map_or(0, |r| (r.num + r.den / 2).checked_div(r.den).unwrap_or(0));
        let starts: Vec<usize> = (0..self.pics.len()).filter(|&n| self.new_gop(n)).collect();
        let time = |n: usize| {
            let code = self.pics[n].time_code?;
            let midnight = TimeCode {
                hours: 24,
                minutes: 0,
                seconds: 0,
                pictures: 0,
                ..code
            };
            code.frames(rate).zip(midnight.frames(rate))
        };
        let mut agree = 0;
        let mut jumps = Vec::new();
        for pair in starts.windows(2) {
            let (Some((from, day)), Some((to, _))) = (time(pair[0]), time(pair[1])) else {
                continue;
            };
            let gop = pair[0]..pair[1];
            let count = gop.len() as u32;
            // Numbers also count B pictures that are missing, which are no reason for concern.
            let highest = gop.clone().filter_map(|n| self.number(n)).max();
            let fields = self.pics[gop]
                .iter()
                .map(|p| 2 + p.extra_fields)
                .sum::<u32>();
            // A step back is a step past midnight, a long one if it is none.
            let passed = if to < from {
                to + day - from
            } else {
                to - from
            };
            // An odd number of fields leaves half a frame to this GOP or the next.
            if passed == count
                || Some(passed) == highest.map(|h| h + 1)
                || (2 * passed).abs_diff(fields) <= fields % 2
            {
                agree += 1;
            } else {
                jumps.push(pair[1]);
            }
        }
        (agree, jumps)
    }
}

/// Whether pictures are missing from the stream right in front of one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Missing {
    No,
    Yes,
    /// The time code jumps in front of a GOP that says it is closed. If it is, this harms nothing.
    /// If its first B pictures use the picture before it all the same, that flag is damaged, and
    /// this counts as `Yes`.
    UnlessClosed,
}

/// Finds where a reference picture is missing from the stream: the pictures around the gap show
/// it, and without this the decoder would predict from the wrong one and not notice. For each unit,
/// given by its first picture, the result is its `lost_references`, and whether pictures are
/// missing right in front of it. An edit that says so (a broken link) is none of the latter.
///
/// The index does this, not the decoder, because the decoder skips B pictures it does not need,
/// and a frame must come out the same whether or not those were decoded.
pub(super) fn lost_references(
    units: &[&Pic],
    overfull: &[bool],
    low_delay: bool,
    rates: [Option<Rational>; 2],
) -> (Vec<[bool; 2]>, Vec<Missing>) {
    let frames = Frames {
        pics: units,
        numbered: units.iter().any(|p| p.temporal_reference.unwrap_or(0) != 0),
        grouped: units.iter().any(|p| p.gop != 0),
    };
    // Where a recording stops and something else begins.
    let mut breaks: Vec<bool> = units.iter().map(|p| p.broken_link).collect();
    for n in frames.jumps(rates) {
        breaks[n] = true;
    }
    let step = frames.step(&breaks);

    let mut result = Vec::with_capacity(units.len());
    let mut missing = vec![Missing::No; units.len()];
    // Of the last two reference pictures, whether another one may be missing in their place.
    let mut lost = [false; 2];
    // Temporal references, when known: of the last reference picture, and of the first frame that
    // shows after the one before it.
    let mut last: Option<u32> = None;
    let mut first_b: Option<u32> = None;
    for (n, pic) in units.iter().enumerate() {
        let own = frames.number(n);
        let new_gop = frames.new_gop(n);
        let after_last = last.map(|last| (last + 1) & 1023);
        // The B pictures that this P picture shows after were cut off.
        let mut cut = false;
        match pic.kind {
            // It may have been a reference picture or not.
            None => lost = [true; 2],
            Some(PictureType::I) => {}
            Some(PictureType::P) => {
                if let (Some(first), Some(own)) = (after_last, own) {
                    // The frames shown between the last reference and this one must be the B
                    // pictures that follow. Only a low_delay stream may leave numbers out.
                    let between = distance(first, own);
                    let next_unknown = units.get(n + 1).is_some_and(|p| p.kind.is_none());
                    let follow = frames.b_after(n) == Some(first) || next_unknown || low_delay;
                    if between >= STEP_BACK || between > 0 && !follow {
                        // A recording may be trimmed right here, with nothing lost before it. In
                        // one that goes on, though, pictures are missing from its middle.
                        let stops = breaks.get(n + 1).is_none_or(|&b| b);
                        cut = stops && step.is_some_and(|step| between < step);
                        if !cut {
                            lost = [true; 2];
                            missing[n] = Missing::Yes;
                        }
                    }
                }
                // A GOP starts with an I picture, and nothing from before a break is of use.
                if new_gop || breaks[n] {
                    lost = [true; 2];
                    if !pic.broken_link {
                        missing[n] = Missing::Yes;
                    }
                }
            }
            Some(PictureType::B) => {
                if let Some(own) = own {
                    // It shows between the last two reference pictures.
                    let too_late = last.is_some_and(|last| distance(last, own) < STEP_BACK);
                    let too_early = first_b.is_some_and(|b| distance(b, own) >= STEP_BACK);
                    if too_late || too_early {
                        lost = [true; 2];
                        missing[n] = Missing::Yes;
                    }
                }
            }
        }
        result.push(lost);
        match pic.kind {
            None => (last, first_b) = (None, None),
            Some(PictureType::I) => {
                // Without any GOP headers, numbers that start again are the only sign of a GOP.
                let restarts = !frames.grouped
                    && (frames.b_after(n) == Some(0)
                        || after_last
                            .zip(own)
                            .is_some_and(|(first, own)| distance(first, own) >= STEP_BACK));
                first_b = if new_gop || restarts {
                    Some(0)
                } else {
                    after_last
                };
                // B pictures right behind it also need the reference picture before it, which is
                // the right one if they start where that one stopped.
                let gap = first_b.zip(frames.b_after(n)).is_some_and(|(a, b)| a != b);
                lost = [lost[1] || breaks[n] || gap, false];
                // Recordings also stop and go on, so a jump of the time code alone harms nothing
                // unless B pictures behind it need the picture before it.
                let leads = units
                    .get(n + 1)
                    .is_some_and(|p| p.kind == Some(PictureType::B));
                if gap {
                    missing[n] = Missing::Yes;
                } else if missing[n] == Missing::No && breaks[n] && leads && !pic.broken_link {
                    missing[n] = if pic.closed_gop {
                        Missing::UnlessClosed
                    } else {
                        Missing::Yes
                    };
                }
                last = own;
            }
            Some(PictureType::P) => {
                first_b = after_last;
                // Behind a cut comes something else.
                lost = [lost[1], cut];
                last = own;
            }
            Some(PictureType::B) => {}
        }
        if overfull[n] {
            lost = [true; 2];
            if let Some(next) = missing.get_mut(n + 1) {
                *next = Missing::Yes;
            }
        }
    }
    (result, missing)
}

#[cfg(test)]
mod tests {
    use super::super::headless_pic;
    use super::*;

    const RATE: Option<Rational> = Some(Rational { num: 25, den: 1 });

    /// Pictures written as type and temporal reference, with "|" for a GOP header, or "|17" for
    /// one whose time code is picture 17.
    fn pictures(text: &str) -> Vec<Pic> {
        let mut gop = 0;
        let mut time_code = None;
        let mut pics = Vec::new();
        for word in text.split_whitespace() {
            if let Some(time) = word.strip_prefix('|') {
                gop += 1;
                time_code = time.parse().ok().map(|frames: u32| TimeCode {
                    drop_frame: false,
                    hours: frames / 90_000,
                    minutes: frames / 1500 % 60,
                    seconds: frames / 25 % 60,
                    pictures: frames % 25,
                });
                continue;
            }
            let mut pic = headless_pic(0, word[1..].parse().ok(), gop, false);
            pic.kind = match &word[..1] {
                "I" => Some(PictureType::I),
                "P" => Some(PictureType::P),
                _ => Some(PictureType::B),
            };
            pic.time_code = time_code.take();
            pics.push(pic);
        }
        pics
    }

    /// For each picture "x" if a reference it uses may be missing, else ".".
    fn marks(pics: &[Pic]) -> String {
        let units: Vec<&Pic> = pics.iter().collect();
        let (lost, _) = lost_references(&units, &vec![false; units.len()], false, [RATE; 2]);
        let mark = |(pic, &[earlier, later]): (&Pic, &[bool; 2])| match pic.kind {
            Some(PictureType::B) if earlier || later => 'x',
            Some(PictureType::P) if later => 'x',
            _ => '.',
        };
        pics.iter().zip(&lost).map(mark).collect()
    }

    fn lost(text: &str) -> String {
        marks(&pictures(text))
    }

    #[test]
    fn a_gap_before_the_last_p_picture_of_a_gop_may_be_cut_b_pictures() {
        assert_eq!(lost("| I0 P3 B1 B2 P6"), ".....");
        assert_eq!(lost("I0 P3 B1 B2 P6"), ".....");
        // Larger than usual, or not at the end.
        assert_eq!(lost("| I0 P3 B1 B2 P7"), "....x");
        assert_eq!(lost("| I0 P3 B1 B2 P6 P9 B7 B8"), "....x...");
        assert_eq!(lost("| I0 P1 P2 P4"), "...x");
        // Nothing to say what is usual.
        assert_eq!(lost("| I0 P3"), ".x");
        // P6 is no further than usual, but may follow a lost P4 or P5: there are such steps.
        assert_eq!(lost("| I0 P3 B1 B2 P4 | I0 P3 B1 B2 P6"), ".........x");
    }

    #[test]
    fn a_cut_in_front_of_another_recording_shows_in_the_time_code() {
        let next = "|0 I0 P3 B1 B2 P6 B4 B5 |7 I0 P3 B1 B2 P4";
        let good = ".".repeat(12);
        assert_eq!(
            lost(&format!("|50 I0 P3 B1 B2 P6 {next}")),
            [".....", &good].concat()
        );
        // Here the time code runs on, so something is missing from the middle.
        let next = "|7 I0 P3 B1 B2 P6 B4 B5 |14 I0 P3 B1 B2 P4";
        assert_eq!(
            lost(&format!("|0 I0 P3 B1 B2 P6 {next}")),
            ["....x", &good].concat()
        );
        // The next recording's first B pictures need what the cut took.
        assert_eq!(
            lost("|50 I0 P3 B1 B2 P6 |10 I2 B0 B1 P5 B3 B4 |16 I2 B0 B1"),
            "......xx......"
        );
    }

    #[test]
    fn a_time_code_that_jumps_is_a_broken_link() {
        let gop = "I2 B0 B1 P5 B3 B4";
        let same = "......";
        let cut = ".xx...";
        for (codes, marks) in [
            ([0, 6, 12, 18], [same, same, same, same]),
            ([0, 12, 18, 24], [same, cut, same, same]),
            // Stepping back, as in joined recordings.
            ([100, 106, 0, 6], [same, same, cut, same]),
            // Midnight.
            ([2_159_988, 2_159_994, 0, 6], [same, same, same, same]),
            ([0, 7, 13, 20], [same, same, same, same]), // agrees once, jumps twice
            ([0, 0, 0, 0], [same, same, same, same]),
            ([0, 12, 24, 36], [same, same, same, same]),
        ] {
            let text: Vec<String> = codes.iter().map(|c| format!("|{c} {gop}")).collect();
            assert_eq!(lost(&text.join(" ")), marks.concat(), "{codes:?}");
        }
        // A lost B picture is no such jump, a lost end is.
        let end = "|6 I2 B0 B1 P5 B3 B4 |12 I2 B0 B1";
        assert_eq!(lost(&format!("|0 I0 P3 B1 P5 B4 {end}")), ".".repeat(14));
        let marks = format!("....{cut}...");
        assert_eq!(lost(&format!("|0 I0 P3 B1 B2 {end}")), marks);
    }

    #[test]
    fn time_codes_count_repeated_fields() {
        // Film at 24 frames in 30: every other frame is shown for three fields. GOPs of 6 frames
        // take 7.5.
        let mut pics = pictures(
            "|0 I2 B0 B1 P5 B3 B4 |7 I2 B0 B1 P5 B3 B4 |15 I2 B0 B1 P5 B3 B4 |24 I2 B0 B1 |27 I2 B0 B1",
        );
        for pic in &mut pics[..18] {
            pic.extra_fields = pic.temporal_reference.unwrap() % 2;
        }
        // The third GOP should take until 22 or 23.
        let expected = [&".".repeat(19)[..], "xx..."].concat();
        assert_eq!(marks(&pics), expected);
    }
}
