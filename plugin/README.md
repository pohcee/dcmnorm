# dcmnorm plugin

Gives Claude the dcmnorm skill, for working with DICOM medical images through two native command-line tools:

- `dcmnorm` reads, inspects, edits, anonymizes, validates, transcodes and renders DICOM files (DICOM to JSON and back,
  tag edits, transfer syntax conversion, PNG/JPEG frames, MP4 movies, multiplanar reformation).
- `dcmtalk` talks to PACS and other DICOM nodes: C-ECHO, C-STORE, C-FIND, C-MOVE and a storage SCP.

The plugin itself is just the skill. It needs the dcmnorm tools on the machine: the first time a task needs them,
Claude checks for them and, if they're missing or older than the version the skill was written for, tells you so.
The dcmnorm project's README describes the ways to get them: a Python package holding prebuilt binaries for Linux,
macOS and Windows (nothing runs in Python), release archives, a Debian package and a container image. MPEG-2 video is built in; H.264
and HEVC video and MP4 output also use the `ffmpeg` command when it's installed.

De-identification (`--set` edits) is only as complete as the edits applied, so verify the output before sharing images.

## Privacy

The plugin and the tools collect nothing and run no service: there is no account, telemetry or server of ours that
receives data.

- `dcmnorm` works on files on your machine (or in Claude's sandbox) and writes only the output files you ask for.
- `dcmtalk` sends data over the network only to the DICOM nodes you name in the command: C-STORE sends the files you
  give it to that peer, C-FIND sends your query keys, C-MOVE asks the peer to send a study to an AE title it knows, and
  the storage SCP receives what peers send it. DICOM files carry patient data, so point these only at nodes you are
  allowed to send that data to.

What Claude itself does with the conversation and any files is covered by Anthropic's terms and privacy policy.

Licensed under Apache-2.0.
