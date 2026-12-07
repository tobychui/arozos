// Package sqlitex stands in for github.com/go-llsqlite/adapter/sqlitex in
// ArozOS. See the parent package.
package sqlitex

import sqlite "github.com/go-llsqlite/adapter"

// Exec always fails.
func Exec(conn *sqlite.Conn, query string, resultFn func(stmt *sqlite.Stmt) error, args ...interface{}) error {
	return sqlite.ErrNotBuilt
}

// ExecScript always fails.
func ExecScript(conn *sqlite.Conn, queries string) error {
	return sqlite.ErrNotBuilt
}
