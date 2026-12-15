# Sources of the video test clips

Synthetic clips are made by `make_clips.py` (see `make.sh`): numpy patterns, encoded by FFmpeg in
the Docker image (two clips by our own writer, see the end), then wrapped as DICOM. They contain no patient data and carry no licence
restriction.

## Real clips

### `mpeg2/real_us_phantom.m2v` (and `.dcm`)

- Source: "Imaging video taken on a COVID-19 lung ultrasound phantom.webm", Wikimedia Commons,
  https://commons.wikimedia.org/wiki/File:Imaging_video_taken_on_a_COVID-19_lung_ultrasound_phantom.webm
  (original file at https://doi.org/10.5518/1485, "image47.webm" of the Research Data Leeds dataset)
- Author: James R. McLaughlan, Lewis Howell and Nicola Ingram, University of Leeds
- Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0 , as stated on the file's Commons page.
- Content: a 2 s ultrasound scan of a lung phantom (no person). The scanner's overlay shows only a
  date, probe and preset text; frames were looked at before adding.
- Changes (as CC BY requires us to say): scaled from 958x460 VP8 to 640x308, re-encoded as
  MPEG-2 Main Profile at Main Level, 30 fps, 60 frames, closed GOP 12 with two B pictures:

      ffmpeg -threads 1 -fflags +bitexact -i src.webm -frames:v 60 \
        -vf scale=640:308:flags=bicubic+bitexact -r 30 -c:v mpeg2video -qscale:v 4 -g 12 -bf 2 \
        -sc_threshold 1000000000 -flags:v +bitexact+cgop -profile:v 4 -level:v 8 \
        -pix_fmt yuv420p -f mpeg2video mpeg2/real_us_phantom.m2v

  The untouched download (SHA-1 4d2ea944ed4d6797ca0e3baad1524d6c02c823ed) is not committed.
- The `.dcm` wrapper is synthetic (SYNTHETIC^VIDEO); the clip is not clinical data.

## Interlaced field pictures

`mpeg2/interlaced_field.m2v` and `mpeg2/interlaced_field_modes.m2v` (and their `.dcm`) are synthetic
too, but not encoded by FFmpeg, which cannot write field pictures, 16x8 motion compensation or
dual prime; no freely licensed real or conformance stream was found. `mpeg2_writer.py`, a small
test-only encoder written from ISO/IEC 13818-2, codes the `endoscopy` pattern by the table
`FIELD_PLAN` in `make_clips.py`:

- `interlaced_field`: 352x288, 20 frames in three GOPs (closed, open, and closed with leading B
  pictures), with frame pictures, field pictures of both orders, I and P fields sharing a frame, P
  and B fields. The writer picks each macroblock's cheapest prediction. Frame markers as usual.
- `interlaced_field_modes`: the same plan at 96x64, with random macroblock modes, vectors and
  quantiser matrices, to reach every kind of prediction. No frame markers.

The writer knows which pictures it meant; `make_clips.py` writes a clip only if FFmpeg decodes it
without complaint to those pictures (within IDCT rounding).
