package backup

// Version is the version of this library and of the arozbackup command.
const Version = "0.1.0-dev"

// FormatVersion is the newest on-disk format version this library writes and
// reads. A backup whose manifest asks for a newer reader (MinReader greater
// than this) is refused with ErrFormatTooNew instead of being misread.
const FormatVersion = 1
