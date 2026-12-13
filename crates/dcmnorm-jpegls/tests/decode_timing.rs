//! A profiling harness, not a check: decodes the raw JPEG-LS codestream at `$JPEGLS_BENCH_FRAME`
//! (e.g. a tomo frame written by `viewer/bench/frame-node.mjs --dump`) 10 times and prints the
//! times. Run it under a profiler:
//!
//! ```sh
//! JPEGLS_BENCH_FRAME=/path/tomo_jls.f0.bin \
//!   perf record -g cargo test --release -p dcmnorm-jpegls --test decode_timing -- --ignored jpegls_decode_timing
//! ```

use std::time::Instant;

use dcmnorm_jpegls::{decode_to_interleaved_bytes_with_options, DecodeImageOptions};

#[test]
#[ignore = "profiling harness; needs JPEGLS_BENCH_FRAME"]
fn jpegls_decode_timing() {
    let path = std::env::var("JPEGLS_BENCH_FRAME").expect("JPEGLS_BENCH_FRAME names a codestream");
    let codestream = std::fs::read(&path).unwrap();
    let options = DecodeImageOptions {
        max_decoded_bytes: 256 * 1024 * 1024,
    };
    let mut times = Vec::new();
    let mut checksum = 0u64;
    for _ in 0..10 {
        let start = Instant::now();
        let (bytes, _) = decode_to_interleaved_bytes_with_options(&codestream, &options).unwrap();
        times.push(start.elapsed().as_secs_f64() * 1000.0);
        checksum = bytes.iter().fold(checksum.wrapping_mul(31), |h, &b| {
            h.wrapping_add(u64::from(b))
        });
    }
    times.sort_by(f64::total_cmp);
    println!(
        "jpegls_decode_timing {path}: median {:.3} ms, min {:.3} ms (checksum {checksum:x})",
        times[times.len() / 2],
        times[0]
    );
}
