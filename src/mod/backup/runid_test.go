package backup

import (
	"context"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/guard"
)

func TestRunID(t *testing.T) {
	start := time.Date(2026, 12, 14, 15, 30, 0, 999, time.FixedZone("x", 8*3600))
	id := NewRunID(start)
	if !strings.HasPrefix(id, "20261214T073000Z-") || !ValidRunID(id) {
		t.Fatalf("NewRunID = %q", id)
	}
	got, err := RunTime(id)
	if err != nil || !got.Equal(start.Truncate(time.Second)) {
		t.Fatalf("RunTime(%q) = %v, %v", id, got, err)
	}
	if other := NewRunID(start); other == id {
		t.Fatalf("two ids for the same second are equal: %q", id)
	}
	if a, b := NewRunID(start), NewRunID(start.Add(time.Second)); a >= b {
		t.Fatalf("ids do not sort by time: %q >= %q", a, b)
	}
}

func TestValidRunID(t *testing.T) {
	for id, want := range map[string]bool{
		"20261214T153000Z-3fa9c1":  true,
		"20261214T153000Z-3FA9C1":  false,
		"20261214T153000Z-3fa9c":   false,
		"20261214T153000Z_3fa9c1":  false,
		"20261314T153000Z-3fa9c1":  false,
		"20261214T153000Z-3fa9c1x": false,
		"../20261214T153000Z-3fa9": false,
		"":                         false,
	} {
		if got := ValidRunID(id); got != want {
			t.Errorf("ValidRunID(%q) = %v, want %v", id, got, want)
		}
		if _, err := RunTime(id); (err == nil) != want {
			t.Errorf("RunTime(%q) error = %v", id, err)
		}
	}
}

func TestOptionsDefaults(t *testing.T) {
	var o *Options
	if o.Now().IsZero() || o.Log() == nil || o.HostName() == "" || o.TempDir() != os.TempDir() {
		t.Fatalf("nil Options gave unusable defaults")
	}
	if o.Ask(context.Background(), guard.Report{}) != guard.Cancel {
		t.Fatalf("a nil Decide must cancel")
	}
	fixed := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	o = &Options{
		Clock:    func() time.Time { return fixed },
		Host:     "nas",
		CacheDir: "cache",
		Decide:   func(context.Context, guard.Report) guard.Decision { return guard.Skip },
	}
	if !o.Now().Equal(fixed) || o.HostName() != "nas" || o.TempDir() != "cache" {
		t.Fatalf("Options fields ignored")
	}
	if o.Ask(context.Background(), guard.Report{}) != guard.Skip {
		t.Fatalf("Decide ignored")
	}
}

func TestWriteReadme(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	if err := WriteReadme(ctx, s); err != nil {
		t.Fatal(err)
	}
	rc, err := s.Get(ctx, ReadmeName, 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	defer rc.Close()
	data, _ := io.ReadAll(rc)
	text := string(data)
	for _, want := range []string{ProjectURL, "arozbackup recycle restore", "kind"} {
		if !strings.Contains(text, want) {
			t.Errorf("README.txt lacks %q", want)
		}
	}
	for i, line := range strings.Split(text, "\n") {
		if len(line) > 80 {
			t.Errorf("README.txt line %d is %d characters wide", i+1, len(line))
		}
	}
	var _ backend.Store = s
}
