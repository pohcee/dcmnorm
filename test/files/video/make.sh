#!/bin/sh
# Makes the video test clips in a container (FFmpeg is not needed on the host).
#
#   test/files/video/make.sh           regenerate every synthetic clip, wrap, write manifest.json
#   test/files/video/make.sh check     run check_clips.py in the image (pydicom is there)
#   test/files/video/make.sh sh        a shell in the image, repo mounted at /work
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
image=dcmnorm-video-clips

docker build -q -t "$image" "$here" >/dev/null

case "${1:-make}" in
  make) cmd="python3 test/files/video/make_clips.py" ;;
  check) cmd="python3 test/files/video/check_clips.py" ;;
  sh) cmd="sh" ;;
  *) echo "usage: $0 [make|check|sh]" >&2; exit 2 ;;
esac

# the caller's uid, so the files are not root-owned
exec docker run --rm -u "$(id -u):$(id -g)" -v "$repo:/work" -w /work \
  ${DOCKER_TTY:+-it} "$image" $cmd
