/*
 * config_auto.h for the Tesseract part of tesseract.wasm (see ../../README.md).
 *
 * WebAssembly has no AVX / SSE / NEON code paths in Tesseract, so none of the
 * HAVE_<cpu feature> macros are set and the generic dot product is used
 * (clang still vectorises it with -msimd128). No libarchive, libcurl or
 * libtiff: models are plain files read through WASI.
 */
#ifndef AROZOS_TESSERACT_CONFIG_AUTO_H
#define AROZOS_TESSERACT_CONFIG_AUTO_H

#define PACKAGE_VERSION "5.5.5"

#endif
