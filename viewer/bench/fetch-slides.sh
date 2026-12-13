#!/usr/bin/env bash
# Downloads the OpenSlide DICOM test slides used by the benchmark into BENCH_DATA/slides/<name>/
# (default viewer/bench/data/slides/), verifies their sha256 and unzips them. These are multi-GB.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA="${BENCH_DATA:-$HERE/data}"
BASE="https://openslide.cs.cmu.edu/download/openslide-testdata/DICOM"

SLIDES=(
  "3DHISTECH-1 f7306843363c08ab86539f52acbe492917c440df50231d06b9b2e1657ac9e6a8"
  "3DHISTECH-2 e42d1260ed240c05e04b46859d7fa2456067e485cc566e7ffba9b8d85988272d"
  "CMU-1-JP2K-RCT-v2 7e919f6bfaf0424f9fb5292e44d32e0c66cae6a43a8aa309a7eca9c44e0c2d1d"
)

for entry in "${SLIDES[@]}"; do
  read -r name sha <<<"$entry"
  dir="$DATA/slides/$name"
  mkdir -p "$dir"
  zip="$dir/$name.zip"
  [[ -f "$zip" ]] || curl -fL --retry 3 -o "$zip" "$BASE/$name.zip"
  echo "$sha  $zip" | sha256sum -c -
  unzip -oq "$zip" -d "$dir"
done
echo "slides in $DATA/slides/"
