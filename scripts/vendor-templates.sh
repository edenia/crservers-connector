#!/bin/sh
# Copies the starter-site renderer and templates (edenia/crservers-site-templates) into vendor/site-templates
# at a pinned commit or tag, from a local clone. The connector image ships this copy (Dockerfile); it never
# fetches templates at run time. Usage: scripts/vendor-templates.sh <tag or commit> [path to the templates clone]
set -eu
REF="${1:?usage: vendor-templates.sh <tag or commit> [templates clone]}"
SRC="${2:-../crservers-site-templates}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/vendor/site-templates"
SHA="$(git -C "$SRC" rev-parse --verify "$REF^{commit}")"
rm -rf "$DEST"
mkdir -p "$DEST"
# git archive takes the committed tree only, never a working copy someone is editing.
git -C "$SRC" archive "$SHA" lib shared templates schema fixtures package.json README.md | tar -x -C "$DEST"
printf '%s\n%s\n' "$REF" "$SHA" > "$DEST/PINNED"
echo "vendored $REF ($SHA) into vendor/site-templates"
