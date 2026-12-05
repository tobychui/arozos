#!/bin/sh
# Builds the OCR engine of src/mod/ocr: Tesseract (LSTM engine) and
# Leptonica compiled to WebAssembly for WASI preview 1. The result goes to
# dist/ next to this script (tesseract.wasm.gz plus the licences of the code
# in it); install.sh copies it into src/mod/ocr/engine/. src/Makefile runs
# both when the engine is missing. See README.md.
#
#   sh build.sh                                    # fetches wasi-sdk itself
#   WASI_SDK=/path/to/wasi-sdk-34.0-<arch>-<os> sh build.sh
#
# Optional: WORK (sources, toolchain and objects, default
# $TMPDIR/arozos-ocr-build), JOBS (parallel compiles, default 4), OUT
# (output file, default dist/tesseract.wasm.gz).
set -eu

TESSERACT_VERSION=5.5.5
TESSERACT_SHA256=b02cf6f37cfc95be5bf7e4b2d39e51997b1ac41f7beb4e2bd16777bb67561c79
LEPTONICA_VERSION=1.87.0
LEPTONICA_SHA256=c73363397f96eb1295602bf44d708a994ad42046c791bf03ea0505d829bdb6a7
WASI_SDK_VERSION=34

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-${TMPDIR:-/tmp}/arozos-ocr-build}
JOBS=${JOBS:-4}
OUT=${OUT:-$HERE/dist/tesseract.wasm.gz}

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	else
		shasum -a 256 "$1" | cut -d ' ' -f 1
	fi
}

# fetch <url> <file> <sha256>: download once into $WORK/dl and check it
fetch() {
	mkdir -p "$WORK/dl"
	if [ ! -f "$WORK/dl/$2" ]; then
		curl -fsSL -o "$WORK/dl/$2.part" "$1"
		mv "$WORK/dl/$2.part" "$WORK/dl/$2"
	fi
	got=$(sha256 "$WORK/dl/$2")
	if [ "$got" != "$3" ]; then
		echo "checksum mismatch for $2: $got" >&2
		exit 1
	fi
}

# The wasi-sdk release for this machine, unless WASI_SDK names one. Checksums
# of the release assets on github.com/WebAssembly/wasi-sdk.
if [ -z "${WASI_SDK:-}" ]; then
	case "$(uname -s)" in
		Linux) sdk_os=linux ;;
		Darwin) sdk_os=macos ;;
		*) echo "no wasi-sdk build for $(uname -s): set WASI_SDK" >&2; exit 1 ;;
	esac
	case "$(uname -m)" in
		x86_64 | amd64) sdk_arch=x86_64 ;;
		arm64 | aarch64) sdk_arch=arm64 ;;
		riscv64) sdk_arch=riscv64 ;;
		*) echo "no wasi-sdk build for $(uname -m): set WASI_SDK" >&2; exit 1 ;;
	esac
	case "$sdk_arch-$sdk_os" in
		x86_64-linux) sdk_sha=b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4 ;;
		arm64-linux) sdk_sha=f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971 ;;
		riscv64-linux) sdk_sha=71417f267b3a2015780b10045707eecec9fef6d064d2f79e82ad0618f9e4eac5 ;;
		x86_64-macos) sdk_sha=87d27fa8adc68dee59bfbf2e22a6d34ef717c34d6bf1d8af2a56fc929d9ce0eb ;;
		arm64-macos) sdk_sha=9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9 ;;
		*) echo "no wasi-sdk build for $sdk_arch-$sdk_os: set WASI_SDK" >&2; exit 1 ;;
	esac
	sdk_name="wasi-sdk-$WASI_SDK_VERSION.0-$sdk_arch-$sdk_os"
	WASI_SDK="$WORK/toolchain/$sdk_name"
	if [ ! -x "$WASI_SDK/bin/clang++" ]; then
		echo "Fetching $sdk_name"
		fetch "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$WASI_SDK_VERSION/$sdk_name.tar.gz" \
			"$sdk_name.tar.gz" "$sdk_sha"
		rm -rf "$WASI_SDK"
		mkdir -p "$WASI_SDK"
		tar -xzf "$WORK/dl/$sdk_name.tar.gz" -C "$WASI_SDK" --strip-components 1
	fi
fi

if [ ! -x "$WASI_SDK/bin/clang++" ]; then
	echo "no clang++ in $WASI_SDK/bin" >&2
	exit 1
fi
case "$("$WASI_SDK/bin/clang" --version | head -n 1)" in
	*wasi-sdk*) ;;
	*) echo "$WASI_SDK is not a wasi-sdk toolchain" >&2; exit 1 ;;
esac

# unpack <file> <folder>: a fresh copy of the sources every build
unpack() {
	rm -rf "$WORK/src/$2"
	mkdir -p "$WORK/src/$2"
	tar -xzf "$WORK/dl/$1" -C "$WORK/src/$2" --strip-components 1
}

fetch "https://github.com/tesseract-ocr/tesseract/archive/refs/tags/$TESSERACT_VERSION.tar.gz" \
	"tesseract-$TESSERACT_VERSION.tar.gz" "$TESSERACT_SHA256"
fetch "https://github.com/DanBloomberg/leptonica/releases/download/$LEPTONICA_VERSION/leptonica-$LEPTONICA_VERSION.tar.gz" \
	"leptonica-$LEPTONICA_VERSION.tar.gz" "$LEPTONICA_SHA256"
unpack "tesseract-$TESSERACT_VERSION.tar.gz" tesseract
unpack "leptonica-$LEPTONICA_VERSION.tar.gz" leptonica

# include/tesseract/version.h, which cmake would generate
major=$(echo "$TESSERACT_VERSION" | cut -d . -f 1)
minor=$(echo "$TESSERACT_VERSION" | cut -d . -f 2)
micro=$(echo "$TESSERACT_VERSION" | cut -d . -f 3)
mkdir -p "$WORK/gen/tesseract"
sed -e "s/@GENERIC_MAJOR_VERSION@/$major/" -e "s/@GENERIC_MINOR_VERSION@/$minor/" \
	-e "s/@GENERIC_MICRO_VERSION@/$micro/" -e "s/@PACKAGE_VERSION@/$TESSERACT_VERSION/" \
	"$WORK/src/tesseract/include/tesseract/version.h.in" > "$WORK/gen/tesseract/version.h"

# The one throw in the engine (a corrupt dropout layer in a model) becomes a
# trap: the module is built without exceptions, and mod/ocr turns a trap into
# an error and starts a fresh instance
sed -e 's/throw std::invalid_argument(/__builtin_trap(); (void)(/' \
	"$WORK/src/tesseract/src/lstm/dropout.cpp" > "$WORK/src/tesseract/src/lstm/dropout.cpp.new"
mv "$WORK/src/tesseract/src/lstm/dropout.cpp.new" "$WORK/src/tesseract/src/lstm/dropout.cpp"
if grep -q "throw " "$WORK/src/tesseract/src/lstm/dropout.cpp"; then
	echo "dropout.cpp patch did not apply" >&2
	exit 1
fi

# src/endianness.h of Leptonica, which configure would generate (WebAssembly
# is little endian)
sed -e "s/@APPLE_UNIVERSAL_BUILD@/0/" -e "s/@ENDIANNESS@/L_LITTLE_ENDIAN/" \
	"$WORK/src/leptonica/src/endianness.h.in" > "$WORK/gen/endianness.h"

rm -rf "$WORK/obj"
make -f "$HERE/Makefile" -j "$JOBS" WASI_SDK="$WASI_SDK" WORK="$WORK" OUT="$OUT"
# The licences travel with the binary built from their code
cp "$WORK/src/tesseract/LICENSE" "$(dirname "$OUT")/LICENSE-tesseract.txt"
cp "$WORK/src/leptonica/leptonica-license.txt" "$(dirname "$OUT")/LICENSE-leptonica.txt"
ls -l "$WORK/obj/tesseract.wasm" "$OUT"
