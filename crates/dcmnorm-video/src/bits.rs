//! A bounds-checked big-endian bit reader. Reading past the end gives `None`, never a panic.

pub(crate) struct BitReader<'a> {
    data: &'a [u8],
    /// Position in bits from the start of `data`.
    pos: usize,
}

impl<'a> BitReader<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        BitReader { data, pos: 0 }
    }

    /// The next `n` (1 to 32) bits without moving on; bits past the end read as 0.
    pub(crate) fn peek(&self, n: u32) -> u32 {
        debug_assert!((1..=32).contains(&n));
        let byte = self.pos / 8;
        let window = match self.data.get(byte..byte + 8) {
            Some(&[a, b, c, d, e, f, g, h]) => u64::from_be_bytes([a, b, c, d, e, f, g, h]),
            _ => {
                let mut last = [0u8; 8];
                for (to, &from) in last.iter_mut().zip(self.data.get(byte..).unwrap_or(&[])) {
                    *to = from;
                }
                u64::from_be_bytes(last)
            }
        };
        ((window << (self.pos % 8)) >> (64 - n)) as u32
    }

    /// Reads `n` (at most 32) bits as a number.
    pub(crate) fn read(&mut self, n: u32) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        let value = self.peek(n);
        self.skip(n as usize)?;
        Some(value)
    }

    pub(crate) fn flag(&mut self) -> Option<bool> {
        self.read(1).map(|b| b == 1)
    }

    /// How many bytes have been read, counting one that was begun as a whole one.
    pub(crate) fn bytes_read(&self) -> usize {
        self.pos.div_ceil(8)
    }

    pub(crate) fn skip(&mut self, n: usize) -> Option<()> {
        let end = self.pos.checked_add(n)?;
        // Without `len * 8`, which overflows a 32-bit usize for a 512 MB body.
        if end.div_ceil(8) > self.data.len() {
            return None;
        }
        self.pos = end;
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_across_bytes_and_stops_at_the_end() {
        let mut r = BitReader::new(&[0b1010_1100, 0b0101_0000]);
        assert_eq!(r.read(3), Some(0b101));
        assert_eq!(r.read(7), Some(0b011_0001));
        assert_eq!(r.flag(), Some(false));
        assert_eq!(r.read(5), Some(0b10000));
        assert_eq!(r.read(1), None);
        assert_eq!(r.skip(1), None);
        assert_eq!(r.peek(32), 0);
    }

    #[test]
    fn peeks_at_every_offset_and_pads_with_zeros() {
        let data: Vec<u8> = (1..=11).map(|i| i * 23).collect();
        let bit = |i: usize| {
            data.get(i / 8)
                .map_or(0, |b| u32::from(b >> (7 - i % 8) & 1))
        };
        for start in 0..88 {
            let mut r = BitReader::new(&data);
            r.skip(start).unwrap();
            for n in 1..=32 {
                let expected = (start..start + n).fold(0, |v, i| v << 1 | bit(i));
                assert_eq!(r.peek(n as u32), expected, "{n} bits at {start}");
            }
        }
    }
}
