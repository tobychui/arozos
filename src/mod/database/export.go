package database

import (
	"io"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"go.etcd.io/bbolt"
)

// opened holds the databases this program has open, by their file, so a
// backup of the files can ask for a consistent copy of one in use instead of
// copying a file that may be written at the same time.
var opened sync.Map // fileKey -> *Database

func fileKey(file string) string {
	abs, err := filepath.Abs(file)
	if err != nil {
		abs = file
	}
	abs = filepath.Clean(abs)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		abs = strings.ToLower(abs)
	}
	return abs
}

// Opened returns the database this program has open on file, or nil.
func Opened(file string) *Database {
	if d, ok := opened.Load(fileKey(file)); ok {
		return d.(*Database)
	}
	return nil
}

// Export writes a consistent copy of the whole database file to w while it
// stays in use, and returns its size.
func (d *Database) Export(w io.Writer) (int64, error) {
	var n int64
	err := d.Db.(*bbolt.DB).View(func(tx *bbolt.Tx) error {
		var err error
		n, err = tx.WriteTo(w)
		return err
	})
	return n, err
}
