package runner

import (
	"context"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func TestModes(t *testing.T) {
	ctx := context.Background()
	warnings := 0
	opts := &backup.Options{Events: func(e backup.Event) {
		if e.Kind == backup.EventWarning {
			warnings++
		}
	}}
	for _, tt := range []struct {
		name             string
		keeps, fail      bool
		active, set      bool
		warnings, onDisk int
	}{
		{"kept", true, false, true, true, 0, 0o750},
		{"not kept", false, false, false, false, 0, 0},
		{"refused", true, true, true, false, 1, 0o700},
	} {
		t.Run(tt.name, func(t *testing.T) {
			warnings = 0
			mem := memory.New(memory.Options{Permissions: tt.keeps})
			if err := mem.MkdirAll(ctx, "d"); err != nil {
				t.Fatal(err)
			}
			tree := faulty.NewTree(mem)
			if tt.fail {
				tree.Add(faulty.Rule{Op: faulty.OpSetMode})
			}
			m := NewModes(tree, New(opts, "run"))
			if m.Active() != tt.active {
				t.Errorf("Active() = %v", m.Active())
			}
			for range 3 {
				if got := m.Set(ctx, "d", 0o750); got != tt.set {
					t.Errorf("Set() = %v", got)
				}
			}
			if m.Set(ctx, "d", 0) {
				t.Error("unknown bits were set")
			}
			if warnings != tt.warnings {
				t.Errorf("%d warnings, want %d", warnings, tt.warnings)
			}
			if info, err := mem.Stat(ctx, "d"); err != nil || int(info.Mode) != tt.onDisk {
				t.Errorf("mode %o, %v; want %o", info.Mode, err, tt.onDisk)
			}
		})
	}
}
