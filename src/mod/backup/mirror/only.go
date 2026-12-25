package mirror

import (
	"io"
	"path"
	"strings"

	"imuslab.com/arozos/mod/backup/scan"
)

// onlySet decides which folders a partial run (RunOptions.Only) walks: the
// folders on the way to a changed path, and everything inside a changed
// path. Paths are compared case-folded, so a source that spells a name
// another way than the watcher did is still walked: walking too much only
// costs time.
type onlySet struct {
	full map[string]bool // changed paths: walked with all inside them
	way  map[string]bool // folders on the way to a changed path
}

func newOnlySet(paths []string) *onlySet {
	o := &onlySet{full: map[string]bool{}, way: map[string]bool{}}
	for _, p := range paths {
		p = strings.Trim(path.Clean("/"+strings.ReplaceAll(p, "\\", "/")), "/")
		if p == "" || p == "." {
			return nil // the whole source changed
		}
		p = scan.Fold(p)
		o.full[p] = true
		for d := parentDir(p); d != ""; d = parentDir(d) {
			o.way[d] = true
		}
	}
	return o
}

// walk reports whether a partial run looks inside a source folder.
func (o *onlySet) walk(dir string) bool {
	if o == nil {
		return true
	}
	dir = scan.Fold(dir)
	if o.way[dir] {
		return true
	}
	for d := dir; d != ""; d = parentDir(d) {
		if o.full[d] {
			return true
		}
	}
	return false
}

// subtree hands every entry below dir to fn in order and returns how many
// there were. Entries before dir are skipped, as find skips them.
func (c *cursor) subtree(dir string, fn func(Entry) error) (int64, error) {
	prefix := c.order.Key(dir) + "/"
	var n int64
	c.asked = false // the remembered answer of find no longer applies
	for !c.done && c.err == nil {
		if !c.have {
			e, err := c.r.Next()
			if err == io.EOF {
				c.done = true
				break
			}
			if err != nil {
				c.err = err
				break
			}
			c.cur, c.have = e, true
		}
		switch {
		case strings.HasPrefix(c.order.Key(c.cur.Path), prefix):
			c.have = false
			n++
			if err := fn(c.cur); err != nil {
				return n, err
			}
		case c.order.Compare(c.cur.Path, dir) < 0:
			c.have = false
		default:
			return n, nil
		}
	}
	return n, c.err
}

// carryDir keeps the hash list entries of a folder a partial run does not
// look inside, as if the walk had found every file unchanged.
func (p *planner) carryDir(dir string) error {
	n, err := p.ix.cur.subtree(dir, func(e Entry) error {
		if e.Gone.IsZero() {
			p.counts.Unchanged++
		} else {
			p.counts.KeptDeleted++
		}
		return p.carry(e)
	})
	p.files += n
	p.rep.Add(n, 0, dir)
	if c := p.ix.cur; c.err != nil {
		// The rest of the list cannot be read: the files after this
		// point are hashed again, as find would have them.
		if !p.ix.warned {
			p.ix.warned = true
			if p.ix.warn != nil {
				p.ix.warn(c.err)
			}
		}
		return nil
	}
	return err
}
