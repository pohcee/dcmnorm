//! A bounds-checked big-endian bit reader, for which reading past the end gives `None`, never a
//! panic, and the writer that is its counterpart.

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

    /// Whether only zeros fill the byte that was begun.
    pub(crate) fn fills_with_zeros(&self) -> bool {
        let begun = self.pos as u32 % 8;
        begun == 0 || self.peek(8 - begun) == 0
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

/// Collects numbers of a few bits each, the highest bit first.
#[derive(Default)]
pub(crate) struct BitWriter {
    bytes: Vec<u8>,
    /// The last `pending` (less than 8) bits written, not yet a whole byte.
    last: u64,
    pending: u32,
}

impl BitWriter {
    /// Writes the low `n` (at most 32) bits of `value`, which has no others.
    #[inline]
    pub(crate) fn put(&mut self, value: u32, n: u32) {
        debug_assert!(n <= 32 && u64::from(value) >> n == 0, "{value} in {n} bits");
        self.last = self.last << n | u64::from(value);
        self.pending += n;
        while self.pending >= 8 {
            self.pending -= 8;
            self.bytes.push((self.last >> self.pending) as u8);
        }
    }

    /// Fills the last byte up with zeros.
    pub(crate) fn align(&mut self) {
        self.put(0, (8 - self.pending) % 8);
    }

    /// How many bits have been written.
    pub(crate) fn len(&self) -> u64 {
        self.bytes.len() as u64 * 8 + u64::from(self.pending)
    }

    /// Everything written, in whole bytes.
    pub(crate) fn finish(mut self) -> Vec<u8> {
        self.align();
        self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_written_is_read_back() {
        let values: Vec<(u32, u32)> = (0..200u32)
            .map(|i| (i.wrapping_mul(0x9E37_79B9) >> (i % 32), 32 - i % 32))
            .collect();
        let mut w = BitWriter::default();
        let mut len = 0;
        for &(value, n) in &values {
            w.put(value, n);
            len += u64::from(n);
            assert_eq!(w.len(), len);
        }
        w.put(0, 0);
        w.align();
        assert_eq!(w.len(), len.next_multiple_of(8));
        let data = w.finish();
        assert_eq!(data.len() as u64, len.div_ceil(8));
        let mut r = BitReader::new(&data);
        for (value, n) in values {
            assert_eq!(r.read(n), Some(value));
        }
    }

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
