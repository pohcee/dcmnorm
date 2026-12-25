# dcmnorm plugin

Gives Claude the dcmnorm skill, for working with DICOM medical images through two native command-line tools:

- `dcmnorm` reads, inspects, edits, anonymizes, validates, transcodes and renders DICOM files (DICOM to JSON and back,
  tag edits, transfer syntax conversion, PNG/JPEG frames, MP4 movies, multiplanar reformation).
- `dcmtalk` talks to PACS and other DICOM nodes: C-ECHO, C-STORE, C-FIND, C-MOVE, a storage SCP, and procedure step
  status reports (N-CREATE and N-SET).

The plugin itself is just the skill. It needs the dcmnorm tools on the machine: the first time a task needs them,
Claude checks for them and, if they're missing or older than the version the skill was written for, tells you so.
The dcmnorm project's README describes the ways to get them: a Python package holding prebuilt binaries for Linux,
macOS and Windows (nothing runs in Python), release archives, a Debian package and a container image. MPEG-2, H.264 and
HEVC video (HEVC is only read) and MP4 output are built in.

De-identification (`--set` edits) is only as complete as the edits applied, so verify the output before sharing images.

This is a file and network toolkit, not a medical device. Don't use its output as a basis for diagnosis or treatment;
a qualified person has to review anything that affects patient care.

## Example prompts

- "Show the patient, study and series details of this DICOM file."
- "Render every frame of this DICOM file to PNG."
- "Remove the patient's name, ID and birth date from this DICOM file, then check the result."
- "Check whether my PACS answers a C-ECHO."

## Troubleshooting and support

- Tools not found, or too old: get a current version as the project's README describes, or give Claude the full path to
  the `dcmnorm` binary.
- A command fails: ask Claude to run it again with `--verbose`.
- A DICOM node rejects the connection: check the host, the port and both AE titles with that node's administrator.

For questions, bugs or security concerns, open an issue on the project's GitHub repository, which is the plugin's
homepage. Never attach patient data to an issue.

## Privacy

The plugin and the tools collect nothing and run no service: there is no account, telemetry or server of ours that
receives data.

- `dcmnorm` works on files on your machine (or in Claude's sandbox) and writes only the output files you ask for.
- `dcmtalk` sends data over the network only to the DICOM nodes you name in the command: C-STORE sends the files you
  give it to that peer, C-FIND sends your query keys, C-MOVE asks the peer to send a study to an AE title it knows,
  N-CREATE and N-SET send the procedure step dataset you give them, and the storage SCP listens on the port you choose
  and saves what peers send it. DICOM files carry patient data, so point these only at nodes you are
  allowed to send that data to.

What Claude itself does with the conversation and any files is covered by Anthropic's terms and privacy policy.

Licensed under Apache-2.0.
