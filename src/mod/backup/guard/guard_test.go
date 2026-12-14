package guard

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"strings"
	"testing"
)

func rules(r Report) string {
	var out []string
	for _, f := range r.Findings {
		out = append(out, string(f.Rule))
	}
	return strings.Join(out, ",")
}

func TestCheck(t *testing.T) {
	tests := []struct {
		name   string
		stats  Stats
		limits Limits
		want   string
	}{
		{"nothing", Stats{Files: 1000}, Limits{}, ""},
		{"few deletes", Stats{Files: 1000, Deleted: 50}, Limits{}, ""},
		{"many deletes", Stats{Files: 1000, Deleted: 201}, Limits{}, "massDelete"},
		{"exactly the percent", Stats{Files: 1000, Deleted: 200}, Limits{}, ""},
		{"small folder below MinCount", Stats{Files: 20, Deleted: 9}, Limits{}, ""},
		{"small folder at MinCount", Stats{Files: 20, Deleted: 10}, Limits{}, "massDelete"},
		{"everything gone from a tiny target", Stats{Files: 3, Deleted: 3}, Limits{}, "massDelete"},
		{"one file target emptied", Stats{Files: 1, Deleted: 1}, Limits{}, ""},
		{"absolute count", Stats{Files: 1000000, Deleted: 5000}, Limits{}, "massDelete"},
		{"modify percent", Stats{Files: 100, Modified: 31}, Limits{}, "massModify"},
		{"modify below", Stats{Files: 100, Modified: 30}, Limits{}, ""},
		{"every file of a tiny target edited", Stats{Files: 3, Modified: 3}, Limits{}, ""},
		{"scrambled", Stats{Files: 100, Modified: 5, Scrambled: 5}, Limits{}, "scrambled"},
		{"scrambled below", Stats{Files: 100, Modified: 4, Scrambled: 4}, Limits{}, ""},
		{"bit rot", Stats{Files: 100, BitRot: 1}, Limits{}, "bitRot"},
		{"several", Stats{Files: 100, Deleted: 50, Modified: 40, Scrambled: 40}, Limits{}, "massDelete,massModify,scrambled"},
		{"renames are not deletes", Stats{Files: 100, Renamed: 100}, Limits{}, ""},
		{"delete check off", Stats{Files: 100, Deleted: 100}, Limits{DeletePercent: -1, DeleteFiles: -1}, ""},
		{"bit rot off", Stats{BitRot: 3}, Limits{BitRotFiles: -1}, ""},
		{"stricter", Stats{Files: 100, Deleted: 6}, Limits{MinCount: 5, DeletePercent: 5}, "massDelete"},
		{"empty target", Stats{Files: 0, Added: 500}, Limits{}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := Check(tt.stats, nil, tt.limits)
			if got := rules(r); got != tt.want {
				t.Fatalf("Check(%+v) tripped %q, want %q", tt.stats, got, tt.want)
			}
			if r.Tripped() != (tt.want != "") {
				t.Fatalf("Tripped() = %v", r.Tripped())
			}
			if r.Stats != tt.stats {
				t.Fatalf("report stats %+v, want %+v", r.Stats, tt.stats)
			}
		})
	}
}

func TestCheckSamplesAndMessages(t *testing.T) {
	var many []string
	for i := 0; i < 30; i++ {
		many = append(many, fmt.Sprintf("dir/file%02d", 29-i))
	}
	r := Check(Stats{Files: 40000, Deleted: 30000}, map[Rule][]string{
		RuleMassDelete: many,
		RuleMassModify: {"not/tripped"},
	}, Limits{})
	if len(r.Findings) != 1 || !r.Has(RuleMassDelete) || r.Has(RuleMassModify) {
		t.Fatalf("findings = %+v", r.Findings)
	}
	f := r.Findings[0]
	if len(f.Samples) != MaxSamples || f.Samples[0] != "dir/file00" {
		t.Fatalf("samples = %q, want the first %d sorted", f.Samples, MaxSamples)
	}
	if !strings.Contains(f.Message, "30,000 of the 40,000") || !strings.Contains(f.Message, "75%") {
		t.Fatalf("message = %q", f.Message)
	}
	if many[0] != "dir/file29" {
		t.Fatalf("Check changed the caller's slice")
	}
}

func TestDecisionString(t *testing.T) {
	for d, want := range map[Decision]string{Cancel: "cancel", Apply: "apply", Skip: "skip", Decision(9): "decision(9)"} {
		if got := d.String(); got != want {
			t.Errorf("%d.String() = %q, want %q", int(d), got, want)
		}
	}
	var zero Decision
	if zero != Cancel {
		t.Fatalf("the zero Decision must be Cancel")
	}
}

func TestEntropy(t *testing.T) {
	random := make([]byte, SampleSize)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	text := bytes.Repeat([]byte("The quick brown fox jumps over the lazy dog. "), 1500)
	tests := []struct {
		name     string
		data     []byte
		min, max float64
	}{
		{"empty", nil, 0, 0},
		{"one value", bytes.Repeat([]byte{7}, 1000), 0, 0},
		{"two values", bytes.Repeat([]byte{0, 1}, 1000), 1, 1},
		{"text", text, 3.5, 5},
		{"random", random, RandomFrom, 8},
	}
	for _, tt := range tests {
		got := Entropy(tt.data)
		if got < tt.min-1e-9 || got > tt.max+1e-9 {
			t.Errorf("Entropy(%s) = %.3f, want %.2f..%.2f", tt.name, got, tt.min, tt.max)
		}
	}
}

func TestScrambled(t *testing.T) {
	tests := []struct {
		before, after float64
		n             int
		want          bool
	}{
		{4.5, 7.99, SampleSize, true},
		{4.5, 7.99, MinSample - 1, false}, // too small to judge
		{7.95, 7.99, SampleSize, false},   // was already compressed
		{4.5, 6.0, SampleSize, false},     // still plain
		{6.99, 7.9, SampleSize, true},
		{7.0, 7.9, SampleSize, false},
	}
	for _, tt := range tests {
		if got := Scrambled(tt.before, tt.after, tt.n); got != tt.want {
			t.Errorf("Scrambled(%v, %v, %d) = %v, want %v", tt.before, tt.after, tt.n, got, tt.want)
		}
	}
}
