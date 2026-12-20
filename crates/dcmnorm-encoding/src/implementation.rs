//! What dcmnorm calls itself in the files it writes and in its associations.

/// Implementation Version Name, for (0002,0013) and for an association: `DCMNORM_<major>.<minor>.<patch>`. A
/// pre-release has its release's name (`DCMNORM_0.32.0` for 0.32.0-rc.1), since with the suffix it wouldn't fit. A version
/// that doesn't fit without one (more than 8 characters, such as 10.100.1000) doesn't compile: shorten the prefix then.
pub const IMPLEMENTATION_VERSION_NAME: &str = concat!(
    "DCMNORM_",
    env!("CARGO_PKG_VERSION_MAJOR"),
    ".",
    env!("CARGO_PKG_VERSION_MINOR"),
    ".",
    env!("CARGO_PKG_VERSION_PATCH")
);

const _: () = assert!(
    is_version_name(IMPLEMENTATION_VERSION_NAME),
    "the implementation version name must have 1 to 16 characters, as DICOM's SH does"
);

/// 1 to 16 characters (SH, PS3.5 6.2; PS3.7 D.3.3.2), of printable ASCII without the backslash, which separates values, and
/// without spaces, which readers may trim.
const fn is_version_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if !bytes[at].is_ascii_graphic() || bytes[at] == b'\\' {
            return false;
        }
        at += 1;
    }
    !bytes.is_empty() && bytes.len() <= 16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_implementation_version_name_is_the_release_s_and_fits() {
        assert!(is_version_name(IMPLEMENTATION_VERSION_NAME));
        let release = env!("CARGO_PKG_VERSION").split('-').next().unwrap();
        assert_eq!(IMPLEMENTATION_VERSION_NAME, format!("DCMNORM_{release}"));
    }

    #[test]
    fn a_version_name_that_is_too_long_or_has_other_characters_is_refused() {
        assert!(is_version_name("DCMNORM_0.32.0"));
        assert!(is_version_name("DCMNORM_10.100.1")); // 16
        for name in [
            "DCMNORM_10.100.10", // 17
            "DCMNORM_10.100.1000",
            "DCMNORM_0.32.0-rc.1",
            "",
            "DCMNORM 1",
            "DCMNORM\\1",
            "DCMNORM_\u{e9}",
        ] {
            assert!(!is_version_name(name), "{}", name);
        }
    }
}
