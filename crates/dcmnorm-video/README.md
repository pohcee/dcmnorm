# dcmnorm-video

Pure-Rust, `#![forbid(unsafe_code)]` video support for `dcmnorm`: the same code
reads and writes video on the command line, in the language bindings and in
WebAssembly, with no FFmpeg. The crate knows nothing about DICOM.

It holds the MPEG-2 decoder and encoder, the container readers and the frame types (`Frame`, `Plane`, `ChromaFormat`,
`ColorInfo`) and the conversion between decoded YCbCr frames and 8-bit RGB or
grey (`to_rgb8`, `to_grey8`, `from_rgb8`, `from_grey8`). All pixel arithmetic is
integer, so output is identical on every target.

Licensed under MIT OR Apache-2.0.
