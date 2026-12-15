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

    /// Reads `n` (at most 32) bits as a number.
    pub(crate) fn read(&mut self, n: u32) -> Option<u32> {
        debug_assert!(n <= 32);
        let end = self.pos.checked_add(n as usize)?;
        // Without `len * 8`, which overflows a 32-bit usize for a 512 MB body.
        if end.div_ceil(8) > self.data.len() {
            return None;
        }
        let mut value = 0u64;
        for i in self.pos..end {
            let bit = (self.data[i / 8] >> (7 - i % 8)) & 1;
            value = (value << 1) | u64::from(bit);
        }
        self.pos = end;
        Some(value as u32)
    }

    pub(crate) fn flag(&mut self) -> Option<bool> {
        self.read(1).map(|b| b == 1)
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
    }
}
