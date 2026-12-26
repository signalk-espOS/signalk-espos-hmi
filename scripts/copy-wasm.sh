#!/usr/bin/env bash
# Stages the LVGL renderer (espos-p4-cockpit-wasm) into webapp/public/wasm/
# so Vite ships it with the page. Run before `vite build`.
#
# Source, in order (a release build only uses the last):
#   1. JLP_WASM_DIR, a local directory holding jlp_wasm.{js,wasm}
#   2. ../espos-p4-cockpit-wasm/public, a sibling checkout
#   3. the wasm repository at JLP_WASM_REF, fetched over HTTPS
#
# JLP_WASM_REF is a pinned commit, not main: a release ships the renderer
# this page was written against, and taking a newer one is a commit here.
# .github/workflows/track-wasm.yml opens that commit as a pull request after
# each release of the renderer; keep the line below in its shape, which that
# workflow edits.
#
# Only a release build (REQUIRE_WASM=1) fails without a bundle. The Signal K
# plugin registry builds with no network, and its tests never load the
# renderer, so every other build goes on and the page reports it missing.
#
# No build ships a renderer that cannot clear a reading (no
# _jlp_set_value_null) or reads no layout stale_s: a lost server or a quiet
# sensor would leave the last values on screen as if they were live. Such a local bundle is passed over for the pinned
# one, and one left staged from before is removed.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${JLP_WASM_DIR:-${REPO_ROOT}/../espos-p4-cockpit-wasm/public}"
DEST="${REPO_ROOT}/webapp/public/wasm"
JLP_WASM_REF="${JLP_WASM_REF:-577eb4d916348057d51cb6e34af648854088ad1a}"
RAW_BASE="${JLP_WASM_URL:-https://raw.githubusercontent.com/signalk-espOS/espos-p4-cockpit-wasm/${JLP_WASM_REF}/public}"

flag="$(printf '%s' "${REQUIRE_WASM:-}" | tr '[:upper:]' '[:lower:]')"
required() { [[ "${flag}" =~ ^(1|true|yes|on)$ ]]; }

mkdir -p "${DEST}"

# usable <js> <wasm>: the null setter, and the layout's stale_s, which
# /hello advertises, read by the player inside the wasm.
usable() { grep -q '_jlp_set_value_null' "$1" && grep -aq 'stale_s' "$2"; }

# A release takes the pinned bundle only, never a local working tree.
if ! required && [[ -f "${SRC}/jlp_wasm.js" && -f "${SRC}/jlp_wasm.wasm" ]]; then
  if usable "${SRC}/jlp_wasm.js" "${SRC}/jlp_wasm.wasm"; then
    cp -f "${SRC}/jlp_wasm.js" "${SRC}/jlp_wasm.wasm" "${DEST}/"
    echo "[copy-wasm] copied the renderer from ${SRC}; npm run test:renderer checks it before you ship it"
    exit 0
  fi
  echo "[copy-wasm] ${SRC} holds a renderer without the null setter or stale_s; taking the pinned one" >&2
fi

# Both files land beside the target and move into place together, so a
# failed fetch never leaves half a bundle or removes an earlier one.
fetch() {
  curl -fsSL --connect-timeout 10 --max-time 120 "${RAW_BASE}/$1" -o "${DEST}/$1.part"
}
if fetch jlp_wasm.js && fetch jlp_wasm.wasm; then
  if usable "${DEST}/jlp_wasm.js.part" "${DEST}/jlp_wasm.wasm.part"; then
    mv -f "${DEST}/jlp_wasm.js.part" "${DEST}/jlp_wasm.js"
    mv -f "${DEST}/jlp_wasm.wasm.part" "${DEST}/jlp_wasm.wasm"
    echo "[copy-wasm] fetched the renderer at ${JLP_WASM_REF}"
    exit 0
  fi
  echo "[copy-wasm] the renderer at ${JLP_WASM_REF} has no null setter or no stale_s" >&2
fi
rm -f "${DEST}/jlp_wasm.js.part" "${DEST}/jlp_wasm.wasm.part"

if required; then
  echo "[copy-wasm] could not get the renderer from ${RAW_BASE}, which a release needs" >&2
  exit 1
fi
if [[ -f "${DEST}/jlp_wasm.js" && -f "${DEST}/jlp_wasm.wasm" ]]; then
  if usable "${DEST}/jlp_wasm.js" "${DEST}/jlp_wasm.wasm"; then
    echo "[copy-wasm] fetch failed; keeping the renderer already staged" >&2
    exit 0
  fi
  echo "[copy-wasm] removing a staged renderer without the null setter or stale_s" >&2
fi
rm -f "${DEST}/jlp_wasm.js" "${DEST}/jlp_wasm.wasm"
echo "[copy-wasm] no renderer: the display page will say so" >&2
