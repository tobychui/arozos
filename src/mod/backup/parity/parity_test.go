package parity

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

const testBlock = 4 << 10

type testSet struct {
	t      *testing.T
	ctx    context.Context
	opts   *backup.Options
	data   []*memory.Tree
	parity []*memory.Tree
	clock  time.Time
	rnd    *rand.Rand
}

func newTestSet(t *testing.T, ndata, nparity int) (*testSet, *Set) {
	t.Helper()
	ts := &testSet{t: t, ctx: context.Background(), clock: time.Date(2026, 12, 19, 3, 0, 0, 0, time.UTC), rnd: rand.New(rand.NewSource(1))}
	ts.opts = &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir(), Clock: func() time.Time { return ts.clock }}
	var data, par []NewDrive
	for i := range ndata {
		tr := memory.New(memory.Options{})
		ts.data = append(ts.data, tr)
		data = append(data, NewDrive{Tree: tr, Label: fmt.Sprintf("Disk %d", i+1)})
	}
	for range nparity {
		tr := memory.New(memory.Options{})
		ts.parity = append(ts.parity, tr)
		par = append(par, NewDrive{Tree: tr})
	}
	s, err := Create(ts.ctx, ts.opts, data, par, CreateOptions{BlockSize: testBlock, SegmentBlocks: 4, Label: "Test set"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	return ts, s
}

// put writes a file of n random bytes on data drive d and returns them.
func (ts *testSet) put(d int, name string, n int) []byte {
	ts.t.Helper()
	b := make([]byte, n)
	ts.rnd.Read(b)
	ts.write(d, name, b)
	return b
}

func (ts *testSet) write(d int, name string, b []byte) {
	ts.t.Helper()
	ts.clock = ts.clock.Add(time.Minute)
	if err := ts.data[d].Put(ts.ctx, name, bytes.NewReader(b), int64(len(b))); err != nil {
		ts.t.Fatal(err)
	}
	if err := ts.data[d].SetModTime(ts.ctx, name, ts.clock); err != nil {
		ts.t.Fatal(err)
	}
}

func (ts *testSet) read(d int, name string) ([]byte, error) {
	rc, err := ts.data[d].Get(ts.ctx, name, 0, -1)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(rc)
}

func (ts *testSet) trees() []backend.Tree {
	var out []backend.Tree
	for _, t := range ts.data {
		out = append(out, t)
	}
	for _, t := range ts.parity {
		out = append(out, t)
	}
	return out
}

func (ts *testSet) open(trees ...backend.Tree) *Set {
	ts.t.Helper()
	if trees == nil {
		trees = ts.trees()
	}
	s, err := Open(ts.ctx, ts.opts, trees...)
	if err != nil {
		ts.t.Fatalf("Open: %v", err)
	}
	return s
}

func (ts *testSet) sync(s *Set) *SyncResult {
	ts.t.Helper()
	r, err := s.Sync(ts.ctx)
	if err != nil {
		ts.t.Fatalf("Sync: %v", err)
	}
	return r
}

func hashOf(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// checkParity recomputes every stripe from the data drives and compares it
// with the segments.
func (ts *testSet) checkParity(s *Set) {
	ts.t.Helper()
	c := s.content
	lanes := c.lanes()
	enc, err := encoder(lanes, len(s.parity))
	if err != nil {
		ts.t.Fatal(err)
	}
	for k := range c.segments() {
		metas := make([]*segMeta, len(s.parity))
		for j, d := range s.parity {
			m, err := readSegMeta(ts.ctx, d.Tree, c, j, k)
			if err != nil {
				ts.t.Fatalf("segment %d of parity %d: %v", k, j, err)
			}
			metas[j] = m
		}
		for i := range metas[0].blocks {
			p := k*int64(c.SegmentBlocks) + int64(i)
			if c.dirty.has(p) {
				continue
			}
			shards := make([][]byte, lanes+len(s.parity))
			for x := range shards {
				shards[x] = make([]byte, c.BlockSize)
			}
			for cc := range lanes {
				f, blk := c.at(cc, p)
				if f == nil {
					if !metas[0].hash(i, cc).zero() {
						ts.t.Errorf("stripe %d lane %d: free but hashed", p, cc)
					}
					continue
				}
				if _, err := readFileBlock(ts.ctx, s.data[cc].Tree, f, blk, shards[cc]); err != nil {
					ts.t.Fatalf("read %s: %v", f.Path, err)
				}
				if blockSum(shards[cc]) != metas[0].hash(i, cc) {
					ts.t.Errorf("stripe %d lane %d: hash of %s does not match", p, cc, f.Path)
				}
			}
			if err := enc.Encode(shards); err != nil {
				ts.t.Fatal(err)
			}
			for j, m := range metas {
				got := make([]byte, c.BlockSize)
				if !readParityBlock(ts.ctx, s.parity[j].Tree, m, k, i, got) {
					ts.t.Errorf("stripe %d parity %d: sum does not match", p, j)
				}
				if !bytes.Equal(got, shards[lanes+j]) {
					ts.t.Errorf("stripe %d parity %d: wrong parity", p, j)
				}
			}
		}
	}
}

func TestSyncWritesParity(t *testing.T) {
	for _, np := range []int{1, 2} {
		t.Run(fmt.Sprintf("parity %d", np), func(t *testing.T) {
			ts, s := newTestSet(t, 3, np)
			ts.put(0, "a.bin", 3*testBlock+100)
			ts.put(0, "dir/b.bin", testBlock)
			ts.put(1, "c.bin", 9*testBlock+1)
			ts.put(2, "empty.txt", 0)
			r := ts.sync(s)
			if r.Added != 4 || r.Files != 4 || r.Generation != 2 {
				t.Fatalf("first sync: %+v", r)
			}
			ts.checkParity(s)

			// Reopen from the drives and change things.
			s = ts.open()
			if s.content.Generation != 2 || len(s.content.files) != 4 {
				t.Fatalf("reopened content: generation %d, %d files", s.content.Generation, len(s.content.files))
			}
			ts.put(0, "a.bin", 2*testBlock)
			if err := ts.data[1].Delete(ts.ctx, "c.bin"); err != nil {
				t.Fatal(err)
			}
			ts.put(2, "d.bin", 5*testBlock)
			r = ts.sync(s)
			if r.Added != 1 || r.Changed != 1 || r.Removed != 1 || r.Files != 4 {
				t.Fatalf("second sync: %+v", r)
			}
			ts.checkParity(s)
			if r := ts.sync(s); !r.NothingToDo {
				t.Errorf("third sync did something: %+v", r)
			}

			st, err := s.Status(ts.ctx)
			if err != nil {
				t.Fatal(err)
			}
			if st.Added+st.Changed+st.Removed != 0 || st.Files != 4 {
				t.Errorf("status after sync: %+v", st)
			}
			ts.put(1, "new.bin", 10)
			st, _ = s.Status(ts.ctx)
			if st.Added != 1 || st.ChangedBytes != 10 {
				t.Errorf("status with a new file: %+v", st)
			}
		})
	}
}

func TestAllocatorFillsLowestPositions(t *testing.T) {
	a := newAllocator(normalize([]Extent{{2, 3}, {7, 1}}))
	got, err := a.take(4)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(got) != "[[0,2] [5,2]]" {
		t.Errorf("take(4) = %v", got)
	}
	got, _ = a.take(3)
	if fmt.Sprint(got) != "[[8,3]]" {
		t.Errorf("take(3) = %v", got)
	}
}

var _ = strings.Contains
