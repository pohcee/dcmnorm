#!/usr/bin/env bash
# Builds the release WASM package (pkg/) inside a clean Debian/Node container so
# releases are reproducible and do not require Rust/wasm-bindgen/binaryen on the host.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

WASM_BINDGEN_VERSION="$(
  awk '
    /^name = "wasm-bindgen"$/ { found = 1; next }
    found && /^version = / { gsub(/"/, "", $3); print $3; exit }
  ' "$REPO_ROOT/Cargo.lock"
)"

docker run --rm -v "$REPO_ROOT":/repo -w /repo/bindings/wasm \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  -e WASM_BINDGEN_VERSION="$WASM_BINDGEN_VERSION" \
  node:22-slim bash -c '
    set -euo pipefail
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates build-essential > /dev/null

    curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y -q --target wasm32-unknown-unknown
    . "$HOME/.cargo/env"

    ARCH="$(uname -m)"
    case "$ARCH" in
      x86_64)
        WB_ARCH="x86_64-unknown-linux-musl"
        BINARYEN_ARCH="x86_64-linux"
        ;;
      aarch64)
        WB_ARCH="aarch64-unknown-linux-musl"
        BINARYEN_ARCH="aarch64-linux"
        ;;
      *)
        WB_ARCH=""
        BINARYEN_ARCH=""
        ;;
    esac

    if [[ -n "$BINARYEN_ARCH" ]]; then
      BINARYEN_VER="123"
      curl -fsSL \
        "https://github.com/WebAssembly/binaryen/releases/download/version_${BINARYEN_VER}/binaryen-version_${BINARYEN_VER}-${BINARYEN_ARCH}.tar.gz" \
        | tar -xz --strip-components=2 -C /usr/local/bin "binaryen-version_${BINARYEN_VER}/bin/wasm-opt"
      echo "Installed prebuilt wasm-opt $(wasm-opt --version)"
    fi

    if [[ -n "$WB_ARCH" ]] && curl -fsSL \
      "https://github.com/rustwasm/wasm-bindgen/releases/download/${WASM_BINDGEN_VERSION}/wasm-bindgen-${WASM_BINDGEN_VERSION}-${WB_ARCH}.tar.gz" \
      | tar -xz --strip-components=1 -C /usr/local/bin "wasm-bindgen-${WASM_BINDGEN_VERSION}-${WB_ARCH}/wasm-bindgen"; then
      echo "Installed prebuilt wasm-bindgen ${WASM_BINDGEN_VERSION}"
    else
      echo "Falling back to cargo install wasm-bindgen-cli ${WASM_BINDGEN_VERSION}..."
      cargo install --locked wasm-bindgen-cli --version "${WASM_BINDGEN_VERSION}"
    fi

    ./build.sh

    chown -R "$HOST_UID:$HOST_GID" /repo/bindings/wasm/pkg /repo/target
  '
