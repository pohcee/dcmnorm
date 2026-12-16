//! Where the NAL units of H.264 and HEVC are in a stream with start codes (Annex B of both).

/// The next start code at or behind `offset`: the position behind it, and its own.
pub(crate) fn find_start_code(data: &[u8], offset: usize) -> Option<(usize, usize)> {
    let mut i = offset;
    while i.saturating_add(2) < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                return Some((i + 3, i));
            }
            if i + 3 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                return Some((i + 4, i));
            }
        }
        i += 1;
    }
    None
}

/// The unit that starts at or behind `from`: the position behind its start code, that of the start
/// code, and its bytes without the zeros behind it.
pub(crate) fn find_unit(stream: &[u8], from: usize) -> Option<(usize, usize, &[u8])> {
    let (start, at) = find_start_code(stream, from)?;
    let end = find_start_code(stream, start).map_or(stream.len(), |(_, next)| next);
    Some((start, at, without_zeros(&stream[start..end])))
}

/// What is left without the zeros at the end, which belong to the next start code.
pub(crate) fn without_zeros(bytes: &[u8]) -> &[u8] {
    let last = bytes.iter().rposition(|&b| b != 0);
    &bytes[..last.map_or(0, |last| last + 1)]
}
