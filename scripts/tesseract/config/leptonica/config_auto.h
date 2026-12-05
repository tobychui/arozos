/*
 * config_auto.h for the Leptonica part of tesseract.wasm (see ../../README.md).
 *
 * The OCR engine is handed raw grayscale pixels by Go, so Leptonica needs
 * none of its image format libraries: every one is off, and Leptonica builds
 * its stub readers and writers in their place.
 */
#ifndef AROZOS_LEPTONICA_CONFIG_AUTO_H
#define AROZOS_LEPTONICA_CONFIG_AUTO_H

#define HAVE_LIBJPEG       0
#define HAVE_LIBTIFF       0
#define HAVE_LIBPNG        0
#define HAVE_LIBZ          0
#define HAVE_LIBGIF        0
#define HAVE_LIBUNGIF      0
#define HAVE_LIBWEBP       0
#define HAVE_LIBWEBP_ANIM  0
#define HAVE_LIBJP2K       0

/* wasi-libc has fmemopen and open_memstream; there is no fstatat or dirfd */
#define HAVE_FMEMOPEN      1
#define HAVE_FSTATAT       0
#define HAVE_DIRFD         0

#endif
