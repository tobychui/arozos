// Package guard holds the safety checks a run makes after planning and
// before it touches the target: a plan that would delete or rewrite an
// alarming share of a backup, rewrite files with content that looks
// encrypted, or overwrite a good copy with a silently damaged source is held
// back until the host decides.
//
// Everything here is a pure function of numbers the engine collects, so a
// host can show the same report, and tests can check every threshold,
// without running a backup.
package guard

import (
	"fmt"
	"math"
	"sort"
)

// Rule names one check.
type Rule string

// The checks.
const (
	// RuleMassDelete: the run would remove many files from the target.
	RuleMassDelete Rule = "massDelete"
	// RuleMassModify: the run would replace many files on the target.
	RuleMassModify Rule = "massModify"
	// RuleScrambled: files that used to hold plain content (text, documents,
	// uncompressed data) now look random, as files do after ransomware
	// encrypts them.
	RuleScrambled Rule = "scrambled"
	// RuleBitRot: a source file's content changed while its size and
	// modification time did not, which is what silent disk corruption looks
	// like. Some programs (encrypted containers) do this on purpose.
	RuleBitRot Rule = "bitRot"
)

// Rules lists every rule in the order reports use.
var Rules = []Rule{RuleMassDelete, RuleMassModify, RuleScrambled, RuleBitRot}

// Decision is the host's answer to a report.
type Decision int

// The answers. The zero value is Cancel, so a host that forgets to answer
// leaves the target untouched.
const (
	// Cancel stops the run before anything on the target changes.
	Cancel Decision = iota
	// Apply carries out the whole plan.
	Apply
	// Skip carries out the plan without the changes the tripped rules
	// flagged: those files stay as they are on the target.
	Skip
)

func (d Decision) String() string {
	switch d {
	case Cancel:
		return "cancel"
	case Apply:
		return "apply"
	case Skip:
		return "skip"
	}
	return fmt.Sprintf("decision(%d)", int(d))
}

// Limits are the thresholds. Zero fields take the defaults; a negative field
// turns its check off.
type Limits struct {
	// MinCount: the percentage checks trip only when at least this many
	// files are affected, so emptying a folder of three files is not an
	// alarm. Default 10.
	MinCount int64 `json:"minCount,omitempty"`

	// DeletePercent of the target's files removed in one run. Default 20.
	DeletePercent float64 `json:"deletePercent,omitempty"`
	// DeleteFiles removed in one run, whatever the percentage. Default 5000.
	DeleteFiles int64 `json:"deleteFiles,omitempty"`

	// ModifyPercent of the target's files replaced in one run. Default 30.
	ModifyPercent float64 `json:"modifyPercent,omitempty"`
	// ModifyFiles replaced in one run, whatever the percentage. Default 5000.
	ModifyFiles int64 `json:"modifyFiles,omitempty"`

	// ScrambledFiles: replaced files whose content went from plain to
	// random-looking. Default 5.
	ScrambledFiles int64 `json:"scrambledFiles,omitempty"`

	// BitRotFiles: source files whose content changed under an unchanged
	// size and time. Default 1.
	BitRotFiles int64 `json:"bitRotFiles,omitempty"`
}

// DefaultLimits are the thresholds used for zero fields.
var DefaultLimits = Limits{
	MinCount:       10,
	DeletePercent:  20,
	DeleteFiles:    5000,
	ModifyPercent:  30,
	ModifyFiles:    5000,
	ScrambledFiles: 5,
	BitRotFiles:    1,
}

// withDefaults fills zero fields.
func (l Limits) withDefaults() Limits {
	d := DefaultLimits
	if l.MinCount == 0 {
		l.MinCount = d.MinCount
	}
	if l.DeletePercent == 0 {
		l.DeletePercent = d.DeletePercent
	}
	if l.DeleteFiles == 0 {
		l.DeleteFiles = d.DeleteFiles
	}
	if l.ModifyPercent == 0 {
		l.ModifyPercent = d.ModifyPercent
	}
	if l.ModifyFiles == 0 {
		l.ModifyFiles = d.ModifyFiles
	}
	if l.ScrambledFiles == 0 {
		l.ScrambledFiles = d.ScrambledFiles
	}
	if l.BitRotFiles == 0 {
		l.BitRotFiles = d.BitRotFiles
	}
	return l
}

// Stats are what a plan would do.
type Stats struct {
	// Files the target held before the run that the run looks after.
	Files int64 `json:"files"`
	// Added files are new on the target.
	Added int64 `json:"added"`
	// Modified files would be replaced by a changed version.
	Modified int64 `json:"modified"`
	// Deleted files would be removed from the target.
	Deleted int64 `json:"deleted"`
	// Renamed files moved on the source and are moved on the target too.
	// They are not counted as deleted and added.
	Renamed int64 `json:"renamed"`
	// Scrambled is the part of Modified whose content went from plain to
	// random-looking.
	Scrambled int64 `json:"scrambled"`
	// BitRot files changed content without changing size or time.
	BitRot int64 `json:"bitRot"`
}

// MaxSamples is how many example paths a finding carries.
const MaxSamples = 20

// Finding is one tripped check.
type Finding struct {
	Rule    Rule     `json:"rule"`
	Count   int64    `json:"count"`
	Message string   `json:"message"`
	Samples []string `json:"samples,omitempty"` // up to MaxSamples paths, for the host to show
}

// Report is the verdict on one plan.
type Report struct {
	Stats    Stats     `json:"stats"`
	Findings []Finding `json:"findings,omitempty"`
}

// Tripped reports whether any check found something.
func (r Report) Tripped() bool {
	return len(r.Findings) > 0
}

// Has reports whether the rule tripped.
func (r Report) Has(rule Rule) bool {
	for _, f := range r.Findings {
		if f.Rule == rule {
			return true
		}
	}
	return false
}

// Check compares plan statistics with the limits. samples gives example
// paths per rule; only those of tripped rules are copied into the report.
func Check(s Stats, samples map[Rule][]string, limits Limits) Report {
	l := limits.withDefaults()
	r := Report{Stats: s}
	add := func(rule Rule, count int64, format string, args ...any) {
		f := Finding{Rule: rule, Count: count, Message: fmt.Sprintf(format, args...)}
		ex := append([]string(nil), samples[rule]...)
		sort.Strings(ex)
		if len(ex) > MaxSamples {
			ex = ex[:MaxSamples]
		}
		f.Samples = ex
		r.Findings = append(r.Findings, f)
	}

	// Everything gone from a target that held files is always worth a
	// question, however few there were: it is what an unmounted source
	// looks like.
	emptied := l.DeletePercent > 0 && s.Files >= 2 && s.Deleted >= s.Files
	if emptied || tripCount(s.Deleted, s.Files, l.MinCount, l.DeletePercent, l.DeleteFiles) {
		add(RuleMassDelete, s.Deleted, "the run would remove %s of the %s files on the target (%s)",
			count(s.Deleted), count(s.Files), percent(s.Deleted, s.Files))
	}
	if tripCount(s.Modified, s.Files, l.MinCount, l.ModifyPercent, l.ModifyFiles) {
		add(RuleMassModify, s.Modified, "the run would replace %s of the %s files on the target (%s)",
			count(s.Modified), count(s.Files), percent(s.Modified, s.Files))
	}
	if l.ScrambledFiles > 0 && s.Scrambled >= l.ScrambledFiles {
		add(RuleScrambled, s.Scrambled, "%s changed files that held plain content now look encrypted or random", count(s.Scrambled))
	}
	if l.BitRotFiles > 0 && s.BitRot >= l.BitRotFiles {
		add(RuleBitRot, s.BitRot, "%s source files changed content without changing size or modification time, which may be disk damage", count(s.BitRot))
	}
	return r
}

// tripCount applies an "N files or P percent" rule. Negative limits are off.
func tripCount(n, total, minCount int64, pct float64, files int64) bool {
	if n <= 0 {
		return false
	}
	if files > 0 && n >= files {
		return true
	}
	return pct > 0 && n >= minCount && total > 0 && float64(n)*100 > pct*float64(total)
}

func count(n int64) string {
	s := fmt.Sprint(n)
	if n < 10000 {
		return s
	}
	var out []byte
	for i := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			out = append(out, ',')
		}
		out = append(out, s[i])
	}
	return string(out)
}

func percent(n, total int64) string {
	if total <= 0 {
		return "all of them"
	}
	return fmt.Sprintf("%.0f%%", float64(n)*100/float64(total))
}

// Entropy returns the Shannon entropy of b in bits per byte: about 4 to 5
// for text, close to 8 for compressed or encrypted data. Empty input is 0.
func Entropy(b []byte) float64 {
	if len(b) == 0 {
		return 0
	}
	var freq [256]int
	for _, c := range b {
		freq[c]++
	}
	n := float64(len(b))
	var h float64
	for _, f := range freq {
		if f == 0 {
			continue
		}
		p := float64(f) / n
		h -= p * math.Log2(p)
	}
	return h
}

// SampleSize is how many bytes from the start of a file Entropy should look
// at. Smaller samples of random data measure well below 8.
const SampleSize = 64 << 10

// Entropy levels, in bits per byte, used by Scrambled.
const (
	// PlainBelow: a sample under this held plain content.
	PlainBelow = 7.0
	// RandomFrom: a sample at or above this looks compressed or encrypted.
	RandomFrom = 7.9
	// MinSample: samples shorter than this say too little to judge.
	MinSample = 4096
)

// Scrambled reports whether a file whose earlier sample had entropy before
// (bits per byte) now looks encrypted, judging by a new sample of n bytes
// with entropy after. Files that were already compressed (photos, videos,
// archives, office documents) never count, so normal edits to them do not
// trip the check.
func Scrambled(before, after float64, n int) bool {
	return before < PlainBelow && after >= RandomFrom && n >= MinSample
}
