#!/usr/bin/env bash
# Copies the engine built by build.sh (dist/) into the Go module, where
# src/mod/ocr embeds it: src/mod/ocr/engine/tesseract.wasm.gz and the
# licences of the code in it.
#
#   bash install.sh            # from dist/ next to this script
#   bash install.sh <folder>   # from another folder holding the same files
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
FROM=${1:-$HERE/dist}
DEST=$(cd "$HERE/../../src/mod/ocr" && pwd)/engine
FILES=(tesseract.wasm.gz LICENSE-tesseract.txt LICENSE-leptonica.txt)

for f in "${FILES[@]}"; do
	if [[ ! -s "$FROM/$f" ]]; then
		echo "missing $FROM/$f: run build.sh first" >&2
		exit 1
	fi
done
# A broken engine would only show when the first picture is read
if ! gzip -t "$FROM/tesseract.wasm.gz"; then
	echo "$FROM/tesseract.wasm.gz is not a valid gzip file" >&2
	exit 1
fi
if [[ "$(gzip -dc "$FROM/tesseract.wasm.gz" | head -c 4 | od -An -tx1 | tr -d ' \n')" != "0061736d" ]]; then
	echo "$FROM/tesseract.wasm.gz does not hold a WebAssembly module" >&2
	exit 1
fi

mkdir -p "$DEST"
for f in "${FILES[@]}"; do
	cp "$FROM/$f" "$DEST/$f.part"
	mv "$DEST/$f.part" "$DEST/$f"
	echo "installed $DEST/$f"
done
