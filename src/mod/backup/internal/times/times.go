// Package times keeps modification times inside the range backups can store.
package times

import "time"

// The dates a hash list can hold: it stores nanoseconds in 64 bits, which
// reach from 1677 to 2262. JSON ends at the year 9999.
var (
	First = time.Date(1678, 1, 1, 0, 0, 0, 0, time.UTC)
	Last  = time.Date(2262, 1, 1, 0, 0, 0, 0, time.UTC)
)

// Clamp moves a date outside the range to its nearest end. File systems do
// hold such dates, mostly by mistake: 1601 is the zero of Windows. Backends
// and sources pass every date they report through it, so that both sides of
// a comparison agree. The zero time, for "not known", stays.
func Clamp(t time.Time) time.Time {
	switch {
	case t.IsZero():
	case t.Before(First):
		return First
	case t.After(Last):
		return Last
	}
	return t
}
