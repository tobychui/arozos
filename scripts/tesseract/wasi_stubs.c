/*
 * wasi_stubs.c: C library functions WASI preview 1 lacks. Leptonica refers to
 * them only in its temp file and debug display helpers, which OCR of a raw
 * pixel buffer never reaches; they fail cleanly if something ever does.
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>

FILE *tmpfile(void) {
	errno = ENOTSUP;
	return NULL;
}

int mkstemp(char *tmpl) {
	(void)tmpl;
	errno = ENOTSUP;
	return -1;
}

int system(const char *command) {
	(void)command;
	return -1;
}
