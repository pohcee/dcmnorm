use crate::h264::decode::bitstream::BitstreamReader;

/// Where decoding may start without an IDR picture (spec D.2.7). It is at the picture that the
/// message comes with, or `recovery_frame_cnt` frame_num values after it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecoveryPoint {
    pub recovery_frame_cnt: u32,
    /// From there on, in output order, pictures are exactly those that a decoder gets which began
    /// earlier; otherwise only about those.
    pub exact_match_flag: bool,
    /// The pictures in front were cut off: what is shown before this one but decoded after it may
    /// refer to others than it should.
    pub broken_link_flag: bool,
}

/// The recovery points among the SEI messages of RBSP data (NAL header byte already stripped).
pub fn recovery_points(rbsp: &[u8]) -> Result<Vec<RecoveryPoint>, &'static str> {
    let mut points = Vec::new();
    let mut offset = 0;

    while offset < rbsp.len() {
        // Check for RBSP trailing bits (byte with MSB set and rest zero, e.g. 0x80)
        if rbsp[offset] == 0x80 && rbsp[offset..].iter().all(|&b| b == 0x80 || b == 0x00) {
            break;
        }

        // Read payloadType: sum of 0xFF bytes, plus final byte < 0xFF
        let mut payload_type: u32 = 0;
        while offset < rbsp.len() && rbsp[offset] == 0xFF {
            payload_type = payload_type.saturating_add(255);
            offset += 1;
        }
        if offset >= rbsp.len() {
            return Err("unexpected end of SEI payload type");
        }
        payload_type = payload_type.saturating_add(rbsp[offset] as u32);
        offset += 1;

        // Read payloadSize: same encoding
        let mut payload_size: u32 = 0;
        while offset < rbsp.len() && rbsp[offset] == 0xFF {
            payload_size = payload_size.saturating_add(255);
            offset += 1;
        }
        if offset >= rbsp.len() {
            return Err("unexpected end of SEI payload size");
        }
        payload_size = payload_size.saturating_add(rbsp[offset] as u32);
        offset += 1;

        let size = payload_size as usize;
        if size > rbsp.len() - offset {
            return Err("SEI payload size exceeds RBSP length");
        }

        let payload_data = &rbsp[offset..offset + size];
        offset += size;

        if payload_type == 6 {
            points.push(parse_recovery_point(payload_data)?);
        }
    }

    Ok(points)
}

fn parse_recovery_point(data: &[u8]) -> Result<RecoveryPoint, &'static str> {
    let mut r = BitstreamReader::new(data);
    let point = RecoveryPoint {
        recovery_frame_cnt: r.read_ue()?,
        exact_match_flag: r.read_bit()? != 0,
        broken_link_flag: r.read_bit()? != 0,
    };
    let _changing_slice_group_idc = r.read_bits(2)?;
    if r.overrun() {
        return Err("recovery point message is too short");
    }
    Ok(point)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_point_messages() {
        let point = |recovery_frame_cnt, exact_match_flag, broken_link_flag| RecoveryPoint {
            recovery_frame_cnt,
            exact_match_flag,
            broken_link_flag,
        };
        // 1 1 0 00 and the alignment 100, as x264 writes it.
        assert_eq!(
            recovery_points(&[6, 1, 0xC4, 0x80]).unwrap(),
            [point(0, true, false)]
        );
        // 00110 (5) 0 1 00 and 1000000, behind a message of another type.
        assert_eq!(
            recovery_points(&[1, 2, 0xAA, 0xBB, 6, 2, 0x32, 0x40, 0x80]).unwrap(),
            [point(5, false, true)]
        );
        assert_eq!(recovery_points(&[1, 1, 0xC4, 0x80]).unwrap(), []);
    }

    #[test]
    fn damaged_messages_are_errors() {
        // Ends in the size, in the payload, and inside the recovery point's fields.
        for rbsp in [
            &[6][..],
            &[6, 0xFF],
            &[6, 3, 0xC4, 0x80],
            &[6, 1, 0x01, 0x80],
        ] {
            assert!(recovery_points(rbsp).is_err(), "{rbsp:?}");
        }
        assert!(recovery_points(&[6, 0, 0x80]).is_err());
    }
}
