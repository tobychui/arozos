package times

import (
	"testing"
	"time"
)

func TestClamp(t *testing.T) {
	now := time.Date(2026, 12, 24, 1, 2, 3, 4, time.UTC)
	for _, c := range []struct{ in, want time.Time }{
		{now, now},
		{time.Time{}, time.Time{}},
		{time.Date(1601, 1, 1, 0, 0, 0, 0, time.UTC), First},
		{time.Date(-5, 1, 1, 0, 0, 0, 0, time.UTC), First},
		{time.Date(2400, 1, 1, 0, 0, 0, 0, time.UTC), Last},
		{time.Date(12000, 1, 1, 0, 0, 0, 0, time.UTC), Last},
	} {
		got := Clamp(c.in)
		if !got.Equal(c.want) {
			t.Errorf("Clamp(%v) = %v, want %v", c.in, got, c.want)
		}
		if _, err := got.MarshalJSON(); err != nil {
			t.Error(err)
		}
		if !got.IsZero() && !time.Unix(0, got.UnixNano()).Equal(got) {
			t.Errorf("%v does not survive a hash list", got)
		}
	}
}
