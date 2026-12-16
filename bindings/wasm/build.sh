#!/usr/bin/env bash
# Builds bindings/wasm/pkg/ (dcmnorm_wasm.js, dcmnorm_wasm.d.ts, dcmnorm_wasm_bg.wasm)
# using cargo + wasm-bindgen-cli (and binaryen >= 117 wasm-opt when available).
# --simd builds the simd128 variant into bindings/wasm/pkg-simd/ instead: profile wasm-release-simd,
# RUSTFLAGS="-C target-feature=+simd128" (dcmnorm-jpeg keeps platform_independent, so JPEG output
# is identical). viewer/bench/results/2026-12-13-phase3-simd.json records the comparison.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT_DIR="$SCRIPT_DIR/pkg"

PROFILE="wasm-release"
TARGET_DIR_PROFILE="wasm-release"
OPTIMIZE=1
SIMD=0

for arg in "$@"; do
  case "$arg" in
    --debug)
      PROFILE="dev"
      TARGET_DIR_PROFILE="debug"
      OPTIMIZE=0
      ;;
    --no-opt)
      OPTIMIZE=0
      ;;
    --simd)
      SIMD=1
      ;;
    -h|--help)
      echo "Usage: ./build.sh [--debug] [--no-opt] [--simd]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

WASM_OPT_FEATURES=()
if [[ "$SIMD" -eq 1 ]]; then
  if [[ "$PROFILE" == "dev" ]]; then
    echo "--simd and --debug cannot be combined" >&2
    exit 1
  fi
  PROFILE="wasm-release-simd"
  TARGET_DIR_PROFILE="wasm-release-simd"
  OUT_DIR="$SCRIPT_DIR/pkg-simd"
  export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C target-feature=+simd128"
  WASM_OPT_FEATURES=(--enable-simd)
fi

WASM_BINDGEN_VERSION="$(
  awk '
    /^name = "wasm-bindgen"$/ { found = 1; next }
    found && /^version = / { gsub(/"/, "", $3); print $3; exit }
  ' "$REPO_ROOT/Cargo.lock"
)"

if [[ -z "$WASM_BINDGEN_VERSION" ]]; then
  echo "Could not determine wasm-bindgen version from Cargo.lock" >&2
  exit 1
fi

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "wasm-bindgen CLI not found. Install matching version ${WASM_BINDGEN_VERSION}:" >&2
  echo "  cargo install --locked wasm-bindgen-cli --version ${WASM_BINDGEN_VERSION}" >&2
  exit 1
fi

INSTALLED_VERSION="$(wasm-bindgen --version | awk '{print $2}')"
if [[ "$INSTALLED_VERSION" != "$WASM_BINDGEN_VERSION" ]]; then
  echo "wasm-bindgen version mismatch: installed ${INSTALLED_VERSION}, Cargo.lock has ${WASM_BINDGEN_VERSION}" >&2
  echo "  cargo install --locked --force wasm-bindgen-cli --version ${WASM_BINDGEN_VERSION}" >&2
  exit 1
fi

echo "Building dcmnorm-wasm (profile=${PROFILE}, target=wasm32-unknown-unknown${RUSTFLAGS:+, RUSTFLAGS=$RUSTFLAGS})..."
cargo build \
  --manifest-path "$REPO_ROOT/Cargo.toml" \
  --package dcmnorm-wasm \
  --target wasm32-unknown-unknown \
  --profile "$PROFILE"

WASM_INPUT="$REPO_ROOT/target/wasm32-unknown-unknown/${TARGET_DIR_PROFILE}/dcmnorm_wasm.wasm"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "Running wasm-bindgen ${WASM_BINDGEN_VERSION} (--target web)..."
wasm-bindgen \
  --target web \
  --out-dir "$OUT_DIR" \
  --out-name dcmnorm_wasm \
  "$WASM_INPUT"

WASM_OUT="$OUT_DIR/dcmnorm_wasm_bg.wasm"
if [[ "$OPTIMIZE" -eq 1 ]]; then
  if command -v wasm-opt >/dev/null 2>&1; then
    WASM_OPT_VER="$(wasm-opt --version | awk '{print $3}')"
    if [[ "$WASM_OPT_VER" =~ ^[0-9]+$ ]] && (( WASM_OPT_VER >= 117 )); then
      # -O3, not -Os: with the codec crates at opt-level 3 (Cargo.toml), -O3 measured fastest within
      # the size budget (viewer/bench/results/2026-12-12-phase3-codec.json). --converge repeats it
      # until nothing gets smaller: about 6 KB less compressed, for another minute.
      echo "Optimizing WASM binary with wasm-opt v${WASM_OPT_VER} -O3 --converge..."
      wasm-opt -O3 --converge \
        --enable-bulk-memory \
        --enable-nontrapping-float-to-int \
        --enable-reference-types \
        --enable-sign-ext \
        --enable-mutable-globals \
        ${WASM_OPT_FEATURES[@]+"${WASM_OPT_FEATURES[@]}"} \
        "$WASM_OUT" -o "$WASM_OUT"
    else
      echo "Note: skipping wasm-opt v${WASM_OPT_VER} (requires binaryen >= 117 for wasm-bindgen reference-types)."
    fi
  else
    echo "Note: wasm-opt (binaryen) not found; skipping post-link WASM size optimization."
  fi
fi

ls -lh "$OUT_DIR"
