# dcmnorm-jpeg2000

Pure-Rust JPEG 2000 Part 1 and HTJ2K Part 15 codecs for `dcmnorm`, backed by [`j2k`](https://github.com/frames-sg/j2k) (`#![forbid(unsafe_code)]`) across both native and WebAssembly (`wasm32-unknown-unknown`) targets:

- `htj2k`: High-Throughput JPEG 2000 (Part 15, `.201`-`.203`) and classic Part 1 decode (`decode` / `decode_into`), plus lossless HTJ2K encode (`LRCP` / `RPCL`).
- `classic`: Classic JPEG 2000 Part 1 (`.90` lossless / `.91` lossy) encode.
- `openjpeg`: Compatibility module forwarding classic JPEG 2000 decode to `htj2k::decode` (pure-Rust `j2k`).
- `threads`: Shared threading policy (`DCMNORM_JPEG2000_THREADS`).

## Key properties

- **Pure Rust, native + WASM.** No C/C++ compiler, OpenJPEG, or vendored OpenHTJ2K required.
- **Explicit threading policy.** Calls inside Rayon worker threads (and on `wasm32`) run serially (`CpuDecodeParallelism::Serial`) to avoid thread-pool oversubscription; standalone calls use `CpuDecodeParallelism::Auto` (bounded by `DCMNORM_JPEG2000_THREADS`, default `min(CPUs, 8)`).
- **Concurrent calls.** Multiple concurrent decoder/encoder instances are thread-safe across threads with no process-wide lock.
- **Truncation rejection.** Truncated codestreams return an error rather than partial pixels. A raw codestream, classic or HTJ2K, that lacks only its end marker (EOC) isn't truncated: it is decoded, with a `tracing` warning, when its tile-part headers prove that all of the image is there (`codestream::missing_end_marker`). One that has an end marker but lacks packets before it is decoded from what is there, also with a warning; `codestream::defect` tells both, and that it could not be told, for a caller to say so where it shows the image. One that is cut off is refused, but `codestream::whole_part_of_cut_off` makes a codestream of its whole tile-parts, if it has any, for a caller that wants to show them.
- **Stuffed bits.** Some encoders set the bit after an `FF` in a packet header that has to be 0 (T.800 B.10.1). Such a codestream is decoded, with a `tracing` warning, when reading its packet headers proves that nothing is missing, and has no `codestream::defect`. This covers classic codestreams with their headers in place and one codeword segment per packet and code-block, in any progression order by layer or resolution, and in those by position with one precinct per resolution level.
- **JP2/JPH fallback.** Raw codestreams are parsed strictly; JP2/JPH-wrapped DICOM fragments fall back to lenient container box parsing when needed.
