package repo

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"runtime"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/index"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// indexEvery is how many uploaded packs a run collects before it writes an
// index file, so that an interrupted run's work is found by the next one.
var indexEvery = 64

func sha256Of(b []byte) pack.ID { return sha256.Sum256(b) }

// packer turns blobs into packs: workers compress and seal, one uploader
// stores full packs and writes index files for them.
type packer struct {
	r     *Repository
	ctx   context.Context
	codec *crypto.Codec
	idx   *index.Index
	lim   *runner.Limiter
	size  int

	// protect, when set, covers each stored pack with recovery records. A
	// failure there ends only the covering: protectErr says why.
	protect    *protector
	protectErr error

	mu       sync.Mutex
	reserved map[pack.ID]bool
	cur      *packBuf
	err      error
	added    struct{ blobs, bytes, stored int64 }

	work    chan blobJob
	workers sync.WaitGroup
	uploads chan *packBuf
	upDone  chan struct{}

	// owned by the uploader
	unindexed []pack.Record
}

type blobJob struct {
	t        byte
	id       pack.ID
	data     []byte
	compress bool
}

type packBuf struct {
	buf     []byte
	entries []pack.Entry
}

func newPacker(ctx context.Context, r *Repository, codec *crypto.Codec, idx *index.Index, lim *runner.Limiter, workers int) *packer {
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
		if workers > 4 {
			workers = 4
		}
	}
	p := &packer{
		r: r, ctx: ctx, codec: codec, idx: idx, lim: lim, size: r.settings.PackSize,
		reserved: map[pack.ID]bool{},
		work:     make(chan blobJob, workers),
		uploads:  make(chan *packBuf, 1),
		upDone:   make(chan struct{}),
	}
	for i := 0; i < workers; i++ {
		p.workers.Add(1)
		go p.worker()
	}
	go p.uploader()
	return p
}

// reserve reports whether a blob is new to the repository and to this
// run, and claims it if so.
func (p *packer) reserve(id pack.ID) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.reserved[id] || p.idx.Has(id) {
		return false
	}
	p.reserved[id] = true
	return true
}

// release gives up a reserved blob that cannot be added after all.
func (p *packer) release(id pack.ID) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.reserved, id)
}

func (p *packer) failed() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.err
}

func (p *packer) fail(err error) {
	p.mu.Lock()
	if p.err == nil {
		p.err = err
	}
	p.mu.Unlock()
}

// add queues a reserved blob; the packer owns data from now on.
func (p *packer) add(t byte, id pack.ID, data []byte, compress bool) error {
	if err := p.failed(); err != nil {
		return err
	}
	select {
	case p.work <- blobJob{t: t, id: id, data: data, compress: compress}:
		return nil
	case <-p.ctx.Done():
		return p.ctx.Err()
	}
}

func (p *packer) worker() {
	defer p.workers.Done()
	for j := range p.work {
		if p.failed() != nil {
			continue
		}
		box, err := p.codec.Seal(j.data, j.compress)
		if err != nil {
			p.fail(err)
			continue
		}
		p.addBox(j.t, j.id, len(j.data), box)
	}
}

// addBox adds a sealed blob to the current pack, handing the pack to the
// uploader once it is full.
func (p *packer) addBox(t byte, id pack.ID, length int, box []byte) {
	p.mu.Lock()
	if p.err != nil {
		p.mu.Unlock()
		return
	}
	if p.cur == nil {
		p.cur = &packBuf{buf: make([]byte, 0, p.size+p.size/8)}
	}
	p.cur.buf = append(p.cur.buf, box...)
	p.cur.entries = append(p.cur.entries, pack.Entry{Type: t, Stored: uint32(len(box)), Length: uint32(length), ID: id})
	p.added.blobs++
	p.added.bytes += int64(length)
	p.added.stored += int64(len(box))
	var full *packBuf
	if len(p.cur.buf) >= p.size {
		full, p.cur = p.cur, nil
	}
	p.mu.Unlock()
	if full != nil {
		select {
		case p.uploads <- full:
		case <-p.ctx.Done():
			p.fail(p.ctx.Err())
		}
	}
}

func (p *packer) uploader() {
	defer close(p.upDone)
	for pb := range p.uploads {
		if p.failed() != nil {
			continue
		}
		if err := p.upload(pb); err != nil {
			p.fail(err)
			continue
		}
		if len(p.unindexed) >= indexEvery {
			if err := p.flushIndex(p.ctx); err != nil {
				p.fail(err)
			}
		}
	}
}

func (p *packer) upload(pb *packBuf) error {
	hb, err := p.codec.Seal(pack.EncodeHeader(pb.entries), true)
	if err != nil {
		return err
	}
	data := append(append(pb.buf, hb...), pack.Trailer(len(hb))...)
	if int64(len(data)) > pack.MaxPack {
		return errors.New("a pack grew past 4 GiB")
	}
	id := sha256Of(data)
	if err := p.r.store.Put(p.ctx, objectName(dataDir, ".pack", id), p.lim.Reader(p.ctx, bytes.NewReader(data)), int64(len(data))); err != nil {
		return err
	}
	rec := pack.Record{ID: id, Size: uint64(len(data)), Entries: pb.entries}
	p.idx.Add(rec)
	p.unindexed = append(p.unindexed, rec)
	if p.protect != nil && p.protectErr == nil {
		if err := p.protect.add(p.ctx, id, data); err != nil {
			if p.ctx.Err() != nil {
				return err
			}
			p.protectErr = err
		}
	}
	return nil
}

func (p *packer) flushIndex(ctx context.Context) error {
	if len(p.unindexed) == 0 {
		return nil
	}
	if _, err := p.r.writeIndex(ctx, p.unindexed); err != nil {
		return err
	}
	p.unindexed = nil
	return nil
}

// finish uploads what is left and writes the last index file. With keep
// false (a failed or canceled run) the partly filled pack is dropped, and
// the packs already stored are still indexed so the next run reuses them.
func (p *packer) finish(keep bool) error {
	close(p.work)
	p.workers.Wait()
	p.mu.Lock()
	last := p.cur
	p.cur = nil
	if p.err != nil {
		keep = false
	}
	p.mu.Unlock()
	if keep && last != nil && len(last.entries) > 0 {
		p.uploads <- last
	}
	close(p.uploads)
	<-p.upDone
	ctx := p.ctx
	if !keep || ctx.Err() != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(p.ctx), time.Minute)
		defer cancel()
	}
	if err := p.flushIndex(ctx); err != nil {
		p.fail(err)
	}
	return p.failed()
}
