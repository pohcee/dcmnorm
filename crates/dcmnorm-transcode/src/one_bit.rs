//! Frames of pixel data with one bit per pixel.
//!
//! The first pixel is in the least significant bit of the first byte, and native frames follow
//! each other without a gap, so a frame may begin inside a byte (PS3.5 8.1.1). In an encapsulated
//! transfer syntax every frame is on its own and begins with a byte.

/// The bytes that this many bits take.
pub(crate) fn bytes_for(bits: usize) -> usize {
    (bits + 7) / 8
}

/// `count` bits of native pixel data from bit `start` on, as a frame of its own. The bits after
/// its end are zero. `None` if the data is too short.
pub fn frame(data: &[u8], start: usize, count: usize) -> Option<Vec<u8>> {
    let end = start.checked_add(count)?;
    let bytes = data.get(start / 8..bytes_for(end))?;
    let shift = start % 8;
    let mut frame: Vec<u8> = if shift == 0 {
        bytes.to_vec()
    } else {
        let next = bytes.iter().skip(1).copied().chain([0]);
        bytes
            .iter()
            .zip(next)
            .map(|(byte, next)| byte >> shift | next << (8 - shift))
            .collect()
    };
    frame.truncate(bytes_for(count));
    if let Some(last) = frame.last_mut().filter(|_| count % 8 != 0) {
        *last &= (1 << (count % 8)) - 1;
    }
    Some(frame)
}

/// Frames of `count` bits each that begin with a byte, put together as native pixel data.
pub fn join<'a>(frames: impl IntoIterator<Item = &'a [u8]>, count: usize) -> Vec<u8> {
    let mut data = Vec::new();
    let mut length = 0;
    for bytes in frames {
        let bytes = frame(bytes, 0, count.min(bytes.len() * 8)).unwrap_or_default();
        let shift = length % 8;
        if shift == 0 {
            data.extend_from_slice(&bytes);
        } else {
            for byte in bytes {
                if let Some(last) = data.last_mut() {
                    *last |= byte << shift;
                }
                data.push(byte >> (8 - shift));
            }
        }
        length += count;
        data.resize(bytes_for(length), 0);
    }
    data
}

#[cfg(test)]
mod tests {
    use super::{bytes_for, frame, join};

    #[test]
    fn frames_come_out_as_they_went_in() {
        let data: Vec<u8> = (0..40u8).map(|at| at.wrapping_mul(151) ^ 0x5A).collect();
        for count in [1, 3, 7, 8, 9, 16, 21, 35, 60] {
            let frames: Vec<_> = (0..320 / count)
                .map(|index| frame(&data, index * count, count).unwrap())
                .collect();
            for (index, frame) in frames.iter().enumerate() {
                assert_eq!(frame.len(), bytes_for(count));
                for bit in 0..frame.len() * 8 {
                    let at = index * count + bit;
                    let wanted = bit < count && data[at / 8] >> (at % 8) & 1 == 1;
                    assert_eq!(frame[bit / 8] >> (bit % 8) & 1 == 1, wanted);
                }
            }
            let bits = 320 / count * count;
            let joined = join(frames.iter().map(Vec::as_slice), count);
            assert_eq!(joined, frame(&data, 0, bits).unwrap(), "{count}");
        }
        assert_eq!(frame(&data, 319, 2), None);
    }
}
