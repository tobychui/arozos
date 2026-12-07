// Package sqlite stands in for github.com/go-llsqlite/adapter in ArozOS.
//
// anacrolix/torrent's storage package keeps piece completion in SQLite
// (through this adapter and the cgo SQLite binding behind it) whenever cgo is
// on. ArozOS never uses that store: the Web Downloader gives every torrent a
// bolt or in-memory piece completion of its own (mod/downloader). go.mod
// points the adapter here, so no C is compiled whether cgo is on or off.
//
// Only the names the torrent library uses exist, and opening a database
// always fails with ErrNotBuilt. Should anything ever ask the library for
// its default store, it logs that and keeps piece completion in memory.
package sqlite

import "errors"

// ErrNotBuilt is returned by everything that would need SQLite.
var ErrNotBuilt = errors.New("SQLite is not part of ArozOS builds")

// OpenFlags are SQLite open flags.
type OpenFlags int

// Conn is never opened.
type Conn struct{}

// OpenConn always fails.
func OpenConn(path string, flags ...OpenFlags) (*Conn, error) {
	return nil, ErrNotBuilt
}

// Close does nothing.
func (c *Conn) Close() error {
	return nil
}

// Stmt is a prepared statement; none is ever made.
type Stmt struct{}

// ColumnInt returns 0.
func (s *Stmt) ColumnInt(col int) int {
	return 0
}
