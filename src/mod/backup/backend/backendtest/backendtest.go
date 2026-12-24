// Package backendtest is the conformance suite for backend implementations.
//
// Every backend in this module runs it, and hosts that bring their own
// backend (such as ArozOS, which adapts its drives) run it too, so all of them
// behave the same way where it matters for backups: atomic writes, exact
// sizes, ranges, listing and name rules.
//
//	func TestConformance(t *testing.T) {
//		backendtest.RunTree(t, func(t *testing.T) backend.Tree {
//			tree, err := local.Open(t.TempDir())
//			if err != nil {
//				t.Fatal(err)
//			}
//			t.Cleanup(func() { tree.Close() })
//			return tree
//		})
//	}
package backendtest

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/rand/v2"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
)

// StoreFactory returns a new, empty Store for one test and registers its own
// cleanup with t.Cleanup.
type StoreFactory func(t *testing.T) backend.Store

// TreeFactory returns a new, empty Tree for one test and registers its own
// cleanup with t.Cleanup.
type TreeFactory func(t *testing.T) backend.Tree

// RunStore runs the Store tests.
func RunStore(t *testing.T, newStore StoreFactory) {
	t.Helper()
	for _, tc := range storeTests {
		t.Run(tc.name, func(t *testing.T) {
			tc.fn(t, newStore(t))
		})
	}
}

// RunTree runs the Store tests and then the Tree tests.
func RunTree(t *testing.T, newTree TreeFactory) {
	t.Helper()
	RunStore(t, func(t *testing.T) backend.Store { return newTree(t) })
	for _, tc := range treeTests {
		t.Run(tc.name, func(t *testing.T) {
			tc.fn(t, newTree(t))
		})
	}
}

type storeTest struct {
	name string
	fn   func(t *testing.T, s backend.Store)
}

type treeTest struct {
	name string
	fn   func(t *testing.T, tr backend.Tree)
}

var storeTests = []storeTest{
	{"PutGet", testPutGet},
	{"PutCreatesParents", testPutCreatesParents},
	{"PutReplaces", testPutReplaces},
	{"LongNames", testLongNames},
	{"PutUnknownSize", testPutUnknownSize},
	{"PutEmpty", testPutEmpty},
	{"PutLarge", testPutLarge},
	{"PutSizeMismatch", testPutSizeMismatch},
	{"PutReaderError", testPutReaderError},
	{"PutCanceled", testPutCanceled},
	{"Missing", testMissing},
	{"GetRange", testGetRange},
	{"Delete", testDelete},
	{"List", testList},
	{"ListStops", testListStops},
	{"InvalidNames", testInvalidNames},
	{"Concurrent", testConcurrent},
}

var treeTests = []treeTest{
	{"MkdirAll", testMkdirAll},
	{"Walk", testWalk},
	{"WalkSkipDir", testWalkSkipDir},
	{"WalkMissing", testWalkMissing},
	{"ReadDir", testReadDir},
	{"Rename", testRename},
	{"SetModTime", testSetModTime},
	{"SetMode", testSetMode},
	{"RemoveDir", testRemoveDir},
	{"DeleteDirectory", testDeleteDirectory},
	{"TreeInvalidNames", testTreeInvalidNames},
}

// invalidNames breaks every rule of the package comment of backend once.
var invalidNames = []string{
	"",
	"/abs",
	"../up",
	"a/../b",
	"a//b",
	"a/./b",
	"./a",
	"a/",
	"a\x00b",
	`a\b`,
	"caf\xe9",
	"x" + backend.TempMarker + "0001",
}

// --- helpers ---------------------------------------------------------------

func ctx() context.Context {
	return context.Background()
}

func randomBytes(n int, seed uint64) []byte {
	r := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

func put(t *testing.T, s backend.Store, name string, data []byte) {
	t.Helper()
	if err := s.Put(ctx(), name, bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatalf("Put(%q): %v", name, err)
	}
}

// readRange reads a range and returns the error from Get or from reading.
func readRange(s backend.Store, name string, off, length int64) ([]byte, error) {
	rc, err := s.Get(ctx(), name, off, length)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(rc)
}

func get(t *testing.T, s backend.Store, name string) []byte {
	t.Helper()
	b, err := readRange(s, name, 0, -1)
	if err != nil {
		t.Fatalf("Get(%q): %v", name, err)
	}
	return b
}

func wantContent(t *testing.T, s backend.Store, name string, want []byte) {
	t.Helper()
	got := get(t, s, name)
	if !bytes.Equal(got, want) {
		t.Fatalf("content of %q: got %d bytes, want %d bytes (%s)", name, len(got), len(want), firstDiff(got, want))
	}
}

func firstDiff(a, b []byte) string {
	for i := 0; i < len(a) && i < len(b); i++ {
		if a[i] != b[i] {
			return fmt.Sprintf("first difference at byte %d", i)
		}
	}
	return "one is a prefix of the other"
}

func wantMissing(t *testing.T, s backend.Store, name string) {
	t.Helper()
	if _, err := s.Stat(ctx(), name); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("Stat(%q) = %v, want ErrNotExist", name, err)
	}
}

func listNames(t *testing.T, s backend.Store, prefix string) []string {
	t.Helper()
	var got []string
	err := s.List(ctx(), prefix, func(info backend.Info) error {
		if info.IsDir {
			t.Errorf("List(%q) reported directory %q", prefix, info.Name)
		}
		got = append(got, info.Name)
		return nil
	})
	if err != nil {
		t.Fatalf("List(%q): %v", prefix, err)
	}
	sort.Strings(got)
	return got
}

func wantNames(t *testing.T, what string, got, want []string) {
	t.Helper()
	sort.Strings(want)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("%s = %q, want %q", what, got, want)
	}
}

// failingReader yields data and then fails with err.
type failingReader struct {
	data []byte
	err  error
}

func (f *failingReader) Read(p []byte) (int, error) {
	if len(f.data) == 0 {
		return 0, f.err
	}
	n := copy(p, f.data)
	f.data = f.data[n:]
	return n, nil
}

// --- Store tests -----------------------------------------------------------

func testPutGet(t *testing.T, s backend.Store) {
	data := randomBytes(1000, 1)
	put(t, s, "a.bin", data)
	wantContent(t, s, "a.bin", data)
	info, err := s.Stat(ctx(), "a.bin")
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if info.Name != "a.bin" || info.Size != 1000 || info.IsDir {
		t.Fatalf("Stat = %+v, want a.bin, 1000 bytes, not a directory", info)
	}
	if info.ModTime.IsZero() && s.Capabilities().ModTimePrecision != 0 {
		t.Fatalf("Stat returned a zero ModTime")
	}
}

func testPutCreatesParents(t *testing.T, s backend.Store) {
	data := []byte("deep")
	put(t, s, "x/y/z/deep.txt", data)
	wantContent(t, s, "x/y/z/deep.txt", data)
}

// Files may use the longest name file systems allow, 255 characters, and be
// replaced under it: temporary names must not add to the length.
func testLongNames(t *testing.T, s backend.Store) {
	for _, base := range []string{strings.Repeat("n", 251) + ".txt", strings.Repeat("字", 80) + ".txt"} {
		name := "long/" + base
		for _, body := range []string{"first version", "second"} {
			put(t, s, name, []byte(body))
			wantContent(t, s, name, []byte(body))
		}
		found := false
		if err := s.List(ctx(), "long/", func(i backend.Info) error {
			found = found || i.Name == name
			return nil
		}); err != nil || !found {
			t.Errorf("List does not report the name of %d bytes (%v)", len(base), err)
		}
		if err := s.Delete(ctx(), name); err != nil {
			t.Errorf("Delete: %v", err)
		}
	}
}

func testPutReplaces(t *testing.T, s backend.Store) {
	put(t, s, "r", []byte("first version"))
	put(t, s, "r", []byte("second"))
	wantContent(t, s, "r", []byte("second"))
	wantNames(t, "List after replacing", listNames(t, s, ""), []string{"r"})
}

func testPutUnknownSize(t *testing.T, s backend.Store) {
	data := randomBytes(70000, 2)
	if err := s.Put(ctx(), "u", bytes.NewReader(data), -1); err != nil {
		t.Fatalf("Put with size -1: %v", err)
	}
	wantContent(t, s, "u", data)
}

func testPutEmpty(t *testing.T, s backend.Store) {
	put(t, s, "empty", nil)
	wantContent(t, s, "empty", []byte{})
	info, err := s.Stat(ctx(), "empty")
	if err != nil || info.Size != 0 {
		t.Fatalf("Stat(empty) = %+v, %v", info, err)
	}
}

func testPutLarge(t *testing.T, s backend.Store) {
	data := randomBytes(5<<20+123, 3)
	put(t, s, "large", data)
	wantContent(t, s, "large", data)
}

func testPutSizeMismatch(t *testing.T, s backend.Store) {
	err := s.Put(ctx(), "short", bytes.NewReader([]byte("12345")), 10)
	if !errors.Is(err, backend.ErrSizeMismatch) {
		t.Fatalf("Put with 5 of 10 bytes = %v, want ErrSizeMismatch", err)
	}
	wantMissing(t, s, "short")

	err = s.Put(ctx(), "long", bytes.NewReader([]byte("1234567890")), 5)
	if !errors.Is(err, backend.ErrSizeMismatch) {
		t.Fatalf("Put with 10 of 5 bytes = %v, want ErrSizeMismatch", err)
	}
	wantMissing(t, s, "long")

	// A failed replace keeps the old object.
	put(t, s, "keep", []byte("old"))
	err = s.Put(ctx(), "keep", bytes.NewReader([]byte("new")), 99)
	if !errors.Is(err, backend.ErrSizeMismatch) {
		t.Fatalf("Put replacing with a short body = %v, want ErrSizeMismatch", err)
	}
	wantContent(t, s, "keep", []byte("old"))
	wantNames(t, "List after failed writes", listNames(t, s, ""), []string{"keep"})
}

func testPutReaderError(t *testing.T, s backend.Store) {
	boom := errors.New("reader failed")
	err := s.Put(ctx(), "broken", &failingReader{data: randomBytes(100000, 4), err: boom}, -1)
	if !errors.Is(err, boom) {
		t.Fatalf("Put with failing reader = %v, want the reader's error", err)
	}
	wantMissing(t, s, "broken")

	put(t, s, "intact", []byte("good copy"))
	err = s.Put(ctx(), "intact", &failingReader{data: []byte("bad"), err: boom}, 50)
	if !errors.Is(err, boom) {
		t.Fatalf("Put replacing with failing reader = %v, want the reader's error", err)
	}
	wantContent(t, s, "intact", []byte("good copy"))
	wantNames(t, "List after failed writes", listNames(t, s, ""), []string{"intact"})
}

func testPutCanceled(t *testing.T, s backend.Store) {
	c, cancel := context.WithCancel(ctx())
	cancel()
	err := s.Put(c, "canceled", bytes.NewReader([]byte("data")), 4)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Put with canceled context = %v, want context.Canceled", err)
	}
	wantMissing(t, s, "canceled")
	wantNames(t, "List after canceled write", listNames(t, s, ""), nil)
}

func testMissing(t *testing.T, s backend.Store) {
	wantMissing(t, s, "nothing")
	if _, err := s.Get(ctx(), "nothing", 0, -1); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("Get(missing) = %v, want ErrNotExist", err)
	}
	if _, err := s.Get(ctx(), "no/such/dir/file", 0, -1); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("Get(missing in missing dir) = %v, want ErrNotExist", err)
	}
}

func testGetRange(t *testing.T, s backend.Store) {
	put(t, s, "digits", []byte("0123456789"))
	tests := []struct {
		off, length int64
		want        string
		ok          bool
	}{
		{0, -1, "0123456789", true},
		{3, 4, "3456", true},
		{0, 10, "0123456789", true},
		{9, 1, "9", true},
		{10, 0, "", true},
		{10, -1, "", true},
		{5, 6, "", false},
		{11, -1, "", false},
		{-1, 2, "", false},
		{0, -2, "", false},
	}
	for _, tt := range tests {
		got, err := readRange(s, "digits", tt.off, tt.length)
		if !tt.ok {
			if !errors.Is(err, backend.ErrRange) {
				t.Errorf("Get(off %d, length %d) = %q, %v, want ErrRange", tt.off, tt.length, got, err)
			}
			continue
		}
		if err != nil || string(got) != tt.want {
			t.Errorf("Get(off %d, length %d) = %q, %v, want %q", tt.off, tt.length, got, err, tt.want)
		}
	}
}

func testDelete(t *testing.T, s backend.Store) {
	put(t, s, "d/gone", []byte("x"))
	if err := s.Delete(ctx(), "d/gone"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	wantMissing(t, s, "d/gone")
	if err := s.Delete(ctx(), "d/gone"); err != nil {
		t.Fatalf("Delete of a missing object = %v, want nil", err)
	}
	if err := s.Delete(ctx(), "never/existed"); err != nil {
		t.Fatalf("Delete in a missing directory = %v, want nil", err)
	}
}

func testList(t *testing.T, s backend.Store) {
	files := map[string]int{"a/1": 1, "a/2": 22, "ab/3": 333, "b": 4, "a.txt": 5}
	for name, size := range files {
		put(t, s, name, randomBytes(size, uint64(size)))
	}
	tests := []struct {
		prefix string
		want   []string
	}{
		{"", []string{"a/1", "a/2", "ab/3", "b", "a.txt"}},
		{"a", []string{"a/1", "a/2", "ab/3", "a.txt"}},
		{"a/", []string{"a/1", "a/2"}},
		{"ab/", []string{"ab/3"}},
		{"a/1", []string{"a/1"}},
		{"zz", nil},
		{"zz/", nil},
		{"missing/dir/", nil},
	}
	for _, tt := range tests {
		wantNames(t, fmt.Sprintf("List(%q)", tt.prefix), listNames(t, s, tt.prefix), tt.want)
	}
	err := s.List(ctx(), "", func(info backend.Info) error {
		if want := int64(files[info.Name]); info.Size != want {
			t.Errorf("List reported %q with size %d, want %d", info.Name, info.Size, want)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
}

func testListStops(t *testing.T, s backend.Store) {
	for i := 0; i < 5; i++ {
		put(t, s, fmt.Sprintf("n/%d", i), []byte{byte(i)})
	}
	stop := errors.New("stop")
	calls := 0
	err := s.List(ctx(), "", func(backend.Info) error {
		calls++
		return stop
	})
	if !errors.Is(err, stop) || calls != 1 {
		t.Fatalf("List with a failing callback = %v after %d calls, want the callback's error after 1", err, calls)
	}
}

func testInvalidNames(t *testing.T, s backend.Store) {
	for _, name := range invalidNames {
		if err := s.Put(ctx(), name, bytes.NewReader(nil), 0); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Put(%q) = %v, want ErrInvalidName", name, err)
		}
		if _, err := s.Stat(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Stat(%q) = %v, want ErrInvalidName", name, err)
		}
		if _, err := s.Get(ctx(), name, 0, -1); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Get(%q) = %v, want ErrInvalidName", name, err)
		}
		if err := s.Delete(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Delete(%q) = %v, want ErrInvalidName", name, err)
		}
	}
	for _, prefix := range []string{"../", "/abs/", "a/../", `a\b/`} {
		err := s.List(ctx(), prefix, func(backend.Info) error { return nil })
		if !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("List(%q) = %v, want ErrInvalidName", prefix, err)
		}
	}
}

func testConcurrent(t *testing.T, s backend.Store) {
	const n = 8
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			data := randomBytes(64<<10, uint64(100+i))
			errs[i] = s.Put(ctx(), fmt.Sprintf("c/%d", i), bytes.NewReader(data), int64(len(data)))
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent Put %d: %v", i, err)
		}
		wantContent(t, s, fmt.Sprintf("c/%d", i), randomBytes(64<<10, uint64(100+i)))
	}
}

// --- Tree tests ------------------------------------------------------------

func walkNames(t *testing.T, tr backend.Tree, dir string) ([]string, map[string]bool) {
	t.Helper()
	var order []string
	isDir := map[string]bool{}
	err := backend.Walk(ctx(), tr, dir, func(info backend.Info) error {
		order = append(order, info.Name)
		isDir[info.Name] = info.IsDir
		return nil
	})
	if err != nil {
		t.Fatalf("Walk(%q): %v", dir, err)
	}
	return order, isDir
}

func testMkdirAll(t *testing.T, tr backend.Tree) {
	for i := 0; i < 2; i++ {
		if err := tr.MkdirAll(ctx(), "d/e/f"); err != nil {
			t.Fatalf("MkdirAll (call %d): %v", i+1, err)
		}
	}
	info, err := tr.Stat(ctx(), "d/e")
	if err != nil || !info.IsDir {
		t.Fatalf("Stat(d/e) = %+v, %v, want a directory", info, err)
	}
	put(t, tr, "file", []byte("x"))
	if err := tr.MkdirAll(ctx(), "file/sub"); err == nil {
		t.Fatalf("MkdirAll below a file succeeded")
	}
}

func testWalk(t *testing.T, tr backend.Tree) {
	put(t, tr, "w/a/1", []byte("1"))
	put(t, tr, "w/a/2", []byte("22"))
	put(t, tr, "w/b", []byte("333"))
	put(t, tr, "top", []byte("4"))
	if err := tr.MkdirAll(ctx(), "w/empty"); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	order, isDir := walkNames(t, tr, "w")
	sorted := append([]string(nil), order...)
	sort.Strings(sorted)
	wantNames(t, "Walk(w)", sorted, []string{"w/a", "w/a/1", "w/a/2", "w/b", "w/empty"})
	for name, dir := range map[string]bool{"w/a": true, "w/a/1": false, "w/b": false, "w/empty": true} {
		if isDir[name] != dir {
			t.Errorf("Walk reported %q IsDir = %v, want %v", name, isDir[name], dir)
		}
	}
	// Sorted depth-first: each directory followed at once by its contents.
	if got := strings.Join(order, ","); got != "w/a,w/a/1,w/a/2,w/b,w/empty" {
		t.Errorf("Walk order = %s, want w/a,w/a/1,w/a/2,w/b,w/empty", got)
	}

	all, _ := walkNames(t, tr, "")
	sort.Strings(all)
	wantNames(t, "Walk(\"\")", all, []string{"top", "w", "w/a", "w/a/1", "w/a/2", "w/b", "w/empty"})

	err := backend.Walk(ctx(), tr, "top", func(backend.Info) error { return nil })
	if !errors.Is(err, backend.ErrNotDir) {
		t.Errorf("Walk of a file = %v, want ErrNotDir", err)
	}
}

func testWalkSkipDir(t *testing.T, tr backend.Tree) {
	put(t, tr, "s/skip/inner", []byte("x"))
	put(t, tr, "s/keep/inner", []byte("y"))
	var seen []string
	err := backend.Walk(ctx(), tr, "s", func(info backend.Info) error {
		seen = append(seen, info.Name)
		if info.Name == "s/skip" {
			return backend.SkipDir
		}
		return nil
	})
	if err != nil {
		t.Fatalf("Walk: %v", err)
	}
	sort.Strings(seen)
	wantNames(t, "Walk with SkipDir", seen, []string{"s/keep", "s/keep/inner", "s/skip"})

	stop := errors.New("stop")
	if err := backend.Walk(ctx(), tr, "s", func(backend.Info) error { return stop }); !errors.Is(err, stop) {
		t.Fatalf("Walk with a failing callback = %v, want the callback's error", err)
	}
}

func testWalkMissing(t *testing.T, tr backend.Tree) {
	err := backend.Walk(ctx(), tr, "no/such/dir", func(backend.Info) error { return nil })
	if !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("Walk(missing) = %v, want ErrNotExist", err)
	}
}

func testReadDir(t *testing.T, tr backend.Tree) {
	put(t, tr, "r/f1", []byte("1"))
	put(t, tr, "r/f22", []byte("22"))
	put(t, tr, "r/sub/deep", []byte("x"))
	if err := tr.MkdirAll(ctx(), "r/empty"); err != nil {
		t.Fatal(err)
	}
	// A failed write must not show up as an entry.
	_ = tr.Put(ctx(), "r/broken", &failingReader{data: []byte("partial"), err: errors.New("cut")}, -1)

	entries, err := tr.ReadDir(ctx(), "r")
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	got := map[string]backend.Info{}
	var names []string
	for _, e := range entries {
		got[e.Name] = e
		names = append(names, e.Name)
	}
	sort.Strings(names)
	wantNames(t, "ReadDir(r)", names, []string{"r/empty", "r/f1", "r/f22", "r/sub"})
	if e := got["r/f22"]; e.IsDir || e.Size != 2 {
		t.Errorf("ReadDir reported r/f22 as %+v", e)
	}
	if e := got["r/sub"]; !e.IsDir {
		t.Errorf("ReadDir reported r/sub as %+v", e)
	}

	root, err := tr.ReadDir(ctx(), "")
	if err != nil || len(root) != 1 || root[0].Name != "r" || !root[0].IsDir {
		t.Fatalf("ReadDir(\"\") = %+v, %v, want just r", root, err)
	}
	if _, err := tr.ReadDir(ctx(), "nothing"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("ReadDir(missing) = %v, want ErrNotExist", err)
	}
	if _, err := tr.ReadDir(ctx(), "r/f1"); !errors.Is(err, backend.ErrNotDir) {
		t.Errorf("ReadDir(file) = %v, want ErrNotDir", err)
	}
}

func testRename(t *testing.T, tr backend.Tree) {
	put(t, tr, "src", []byte("moving"))
	if err := tr.Rename(ctx(), "src", "dst/sub/moved"); err != nil {
		t.Fatalf("Rename into a new directory: %v", err)
	}
	wantMissing(t, tr, "src")
	wantContent(t, tr, "dst/sub/moved", []byte("moving"))

	put(t, tr, "other", []byte("replacement"))
	if err := tr.Rename(ctx(), "other", "dst/sub/moved"); err != nil {
		t.Fatalf("Rename over an existing file: %v", err)
	}
	wantContent(t, tr, "dst/sub/moved", []byte("replacement"))

	if err := tr.Rename(ctx(), "nothing", "x"); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("Rename(missing) = %v, want ErrNotExist", err)
	}
	if err := tr.Rename(ctx(), "dst", "dst2"); !errors.Is(err, backend.ErrIsDir) {
		t.Fatalf("Rename(directory) = %v, want ErrIsDir", err)
	}
}

func testSetMode(t *testing.T, tr backend.Tree) {
	put(t, tr, "dir/run.sh", []byte("one"))
	mode := func(name string) fs.FileMode {
		t.Helper()
		info, err := tr.Stat(ctx(), name)
		if err != nil {
			t.Fatalf("Stat(%s): %v", name, err)
		}
		return info.Mode
	}
	m := backend.Modes(tr)
	if m == nil {
		if got := mode("dir/run.sh"); got != 0 {
			t.Fatalf("Mode = %o on a backend that keeps no permission bits", got)
		}
		t.Skip("backend does not keep permission bits")
	}
	for name, want := range map[string]fs.FileMode{"dir/run.sh": 0o750, "dir": 0o710} {
		if err := m.SetMode(ctx(), name, want|fs.ModeSetuid); err != nil {
			t.Fatalf("SetMode(%s): %v", name, err)
		}
		if got := mode(name); got != want {
			t.Errorf("Mode of %s = %o, want %o", name, got, want)
		}
	}
	entries, err := tr.ReadDir(ctx(), "dir")
	if err != nil || len(entries) != 1 || entries[0].Mode != 0o750 {
		t.Errorf("ReadDir = %+v, %v; want mode 750", entries, err)
	}
	put(t, tr, "dir/run.sh", []byte("two"))
	if got := mode("dir/run.sh"); got != 0o750 {
		t.Errorf("Mode = %o after Put replaced the file, want 750", got)
	}
	if err := tr.Rename(ctx(), "dir/run.sh", "moved.sh"); err != nil {
		t.Fatal(err)
	}
	if got := mode("moved.sh"); got != 0o750 {
		t.Errorf("Mode = %o after Rename, want 750", got)
	}
	if err := m.SetMode(ctx(), "nothing", 0o600); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("SetMode(missing) = %v, want ErrNotExist", err)
	}
	if err := m.SetMode(ctx(), "../x", 0o600); !errors.Is(err, backend.ErrInvalidName) {
		t.Errorf("SetMode(../x) = %v, want ErrInvalidName", err)
	}
}

func testSetModTime(t *testing.T, tr backend.Tree) {
	prec := tr.Capabilities().ModTimePrecision
	if prec == 0 {
		t.Skip("backend does not keep modification times")
	}
	when := time.Date(2020, time.March, 4, 5, 6, 8, 0, time.UTC)
	put(t, tr, "timed", []byte("t"))
	if err := tr.SetModTime(ctx(), "timed", when); err != nil {
		t.Fatalf("SetModTime: %v", err)
	}
	info, err := tr.Stat(ctx(), "timed")
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if d := info.ModTime.Sub(when); d < -prec || d > prec {
		t.Fatalf("ModTime = %v, want %v within %v", info.ModTime, when, prec)
	}
	if err := tr.MkdirAll(ctx(), "tdir"); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := tr.SetModTime(ctx(), "tdir", when); err != nil {
		t.Fatalf("SetModTime(directory): %v", err)
	}
	if err := tr.SetModTime(ctx(), "nothing", when); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("SetModTime(missing) = %v, want ErrNotExist", err)
	}
}

func testRemoveDir(t *testing.T, tr backend.Tree) {
	if err := tr.MkdirAll(ctx(), "rd/x"); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := tr.RemoveDir(ctx(), "rd"); !errors.Is(err, backend.ErrNotEmpty) {
		t.Fatalf("RemoveDir(non-empty) = %v, want ErrNotEmpty", err)
	}
	if err := tr.RemoveDir(ctx(), "rd/x"); err != nil {
		t.Fatalf("RemoveDir(empty): %v", err)
	}
	wantMissing(t, tr, "rd/x")
	if err := tr.RemoveDir(ctx(), "rd/x"); err != nil {
		t.Fatalf("RemoveDir(missing) = %v, want nil", err)
	}
	if err := tr.RemoveDir(ctx(), "rd"); err != nil {
		t.Fatalf("RemoveDir(now empty): %v", err)
	}
	put(t, tr, "plain", []byte("x"))
	if err := tr.RemoveDir(ctx(), "plain"); !errors.Is(err, backend.ErrNotDir) {
		t.Fatalf("RemoveDir(file) = %v, want ErrNotDir", err)
	}
}

func testDeleteDirectory(t *testing.T, tr backend.Tree) {
	put(t, tr, "keepdir/f", []byte("x"))
	if err := tr.Delete(ctx(), "keepdir"); !errors.Is(err, backend.ErrIsDir) {
		t.Fatalf("Delete(directory) = %v, want ErrIsDir", err)
	}
	wantContent(t, tr, "keepdir/f", []byte("x"))
}

func testTreeInvalidNames(t *testing.T, tr backend.Tree) {
	when := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	put(t, tr, "ok", []byte("x"))
	for _, name := range invalidNames {
		if name == "" {
			continue // "" is the root for Walk; covered below for the others
		}
		if err := tr.MkdirAll(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("MkdirAll(%q) = %v, want ErrInvalidName", name, err)
		}
		if err := tr.Rename(ctx(), "ok", name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Rename(ok, %q) = %v, want ErrInvalidName", name, err)
		}
		if err := tr.Rename(ctx(), name, "ok2"); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Rename(%q, ok2) = %v, want ErrInvalidName", name, err)
		}
		if err := tr.SetModTime(ctx(), name, when); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("SetModTime(%q) = %v, want ErrInvalidName", name, err)
		}
		if _, err := tr.ReadDir(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("ReadDir(%q) = %v, want ErrInvalidName", name, err)
		}
		if err := tr.RemoveDir(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("RemoveDir(%q) = %v, want ErrInvalidName", name, err)
		}
	}
	for _, name := range []string{""} {
		if err := tr.MkdirAll(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("MkdirAll(%q) = %v, want ErrInvalidName", name, err)
		}
		if err := tr.RemoveDir(ctx(), name); !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("RemoveDir(%q) = %v, want ErrInvalidName (the root cannot be removed)", name, err)
		}
	}
	wantContent(t, tr, "ok", []byte("x"))
}
