package downloader

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
	"imuslab.com/arozos/mod/netguard"
)

/*
	Web downloads

	The first request asks for "bytes=0-". A 206 answer means the server
	takes ranges: that answer's body becomes the first connection, and each
	extra connection takes half of the largest range nobody has finished
	(work stealing), so connections that finish early keep helping until
	the end. Ranges are kept in Task.Segments and written to disk every few
	seconds, which makes a paused or interrupted download continue where it
	stopped; If-Range makes the server send the whole file again when it
	changed in between. A 200 answer (no range support, or unknown size)
	is read in one piece and starts over after a pause.
*/

const (
	minSplit      = 1 << 20 //Never split a range into parts smaller than this
	segmentTries  = 6       //Attempts per range before the download fails
	maxTorrentGet = 10 << 20
	userAgent     = "Mozilla/5.0 (compatible; ArozOS-Downloader/1.0)"
)

// errRemoteChanged makes a download start over: the file on the server is
// not the one the saved ranges belong to.
var errRemoteChanged = errors.New("The file on the server changed")

// httpStatusError is an answer that is not the file.
type httpStatusError struct {
	code   int
	status string
}

func (e *httpStatusError) Error() string {
	return "The server answered " + e.status
}

func (e *httpStatusError) retryable() bool {
	return e.code == http.StatusRequestTimeout || e.code == http.StatusTooEarly ||
		e.code == http.StatusTooManyRequests || e.code >= 500
}

// newHTTPClient returns a client for one download. Each connection gets its
// own TCP connection (HTTP/1.1), which is what makes several connections
// faster than one on servers that limit each connection.
func (m *Manager) newHTTPClient(allowPrivate bool) *http.Client {
	tr := &http.Transport{
		DialContext:           newDialer(allowPrivate),
		MaxIdleConnsPerHost:   maxConnectionLimit,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   20 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		ExpectContinueTimeout: time.Second,
		TLSNextProto:          map[string]func(string, *tls.Conn) http.RoundTripper{},
	}
	if allowPrivate {
		tr.Proxy = http.ProxyFromEnvironment
	}
	if m.transportHook != nil {
		m.transportHook(tr)
	}
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("Too many redirects")
			}
			return nil
		},
	}
}

// httpRequest builds a request of a task; start < 0 asks for no range.
func httpRequest(ctx context.Context, t *Task, start, end int64) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.URL, nil)
	if err != nil {
		return nil, permanent("This is not a valid link: " + err.Error())
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "*/*")
	for k, v := range t.Headers {
		req.Header.Set(k, v)
	}
	if t.Username != "" || t.Password != "" {
		req.SetBasicAuth(t.Username, t.Password)
	}
	//Ranges are byte ranges of the file as stored, never of a compressed copy
	req.Header.Set("Accept-Encoding", "identity")
	if start >= 0 {
		if end >= 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
		} else {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", start))
		}
		if t.Validator != "" && start > 0 {
			req.Header.Set("If-Range", t.Validator)
		}
	}
	return req, nil
}

// contentRange parses "bytes 0-99/1000" into 0, 99, 1000 (total -1 for "*").
func contentRange(h string) (start, end, total int64, ok bool) {
	h = strings.TrimSpace(h)
	if !strings.HasPrefix(h, "bytes ") {
		return 0, 0, 0, false
	}
	h = strings.TrimPrefix(h, "bytes ")
	slash := strings.Index(h, "/")
	dash := strings.Index(h, "-")
	if slash < 0 || dash < 0 || dash > slash {
		return 0, 0, 0, false
	}
	var err error
	if start, err = strconv.ParseInt(h[:dash], 10, 64); err != nil {
		return 0, 0, 0, false
	}
	if end, err = strconv.ParseInt(h[dash+1:slash], 10, 64); err != nil {
		return 0, 0, 0, false
	}
	if h[slash+1:] == "*" {
		total = -1
	} else if total, err = strconv.ParseInt(h[slash+1:], 10, 64); err != nil {
		return 0, 0, 0, false
	}
	return start, end, total, true
}

// validatorOf returns the strong ETag of an answer, else its Last-Modified.
func validatorOf(resp *http.Response) string {
	if etag := resp.Header.Get("ETag"); etag != "" && !strings.HasPrefix(etag, "W/") {
		return etag
	}
	return resp.Header.Get("Last-Modified")
}

func (m *Manager) runHTTP(ctx context.Context, j *job) error {
	client := m.newHTTPClient(j.allowPrivate)
	defer client.CloseIdleConnections()
	for restarts := 0; ; restarts++ {
		err := m.httpAttempt(ctx, j, client)
		if errors.Is(err, errRemoteChanged) && restarts < 2 {
			j.update(func(t *Task) {
				t.Segments = nil
				t.Done = 0
				t.Validator = ""
			})
			j.rs.done.Store(0)
			continue
		}
		return err
	}
}

// httpAttempt downloads the file once: from the start, or from the saved
// ranges.
func (m *Manager) httpAttempt(ctx context.Context, j *job, client *http.Client) error {
	t := j.snapshot()
	partial, err := j.partialPath(t.Name)
	if err != nil {
		return err
	}
	resume := t.Resumable && t.Size > 0 && len(t.Segments) > 0 && fileSize(partial) == t.Size
	if resume {
		f, err := openPartial(partial, false, 0)
		if err != nil {
			return err
		}
		err = m.httpSegments(ctx, j, client, f, t.Segments, nil)
		f.Close()
		if err != nil {
			return err
		}
		return m.httpComplete(j, partial)
	}

	//Start from the beginning
	j.rs.setPhase(PhaseConnecting)
	req, err := httpRequest(ctx, &t, 0, -1)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return httpError(ctx, err)
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		//Some servers refuse a range on an empty file
		resp.Body.Close()
		req, _ = httpRequest(ctx, &t, -1, -1)
		resp, err = client.Do(req)
		if err != nil {
			return httpError(ctx, err)
		}
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		resp.Body.Close()
		return &httpStatusError{code: resp.StatusCode, status: resp.Status}
	}

	size := resp.ContentLength
	resumable := false
	if resp.StatusCode == http.StatusPartialContent {
		start, _, total, ok := contentRange(resp.Header.Get("Content-Range"))
		if !ok || start != 0 {
			resp.Body.Close()
			return errors.New("The server sent an invalid range")
		}
		size = total
		resumable = total > 0
	}
	name := t.Name
	if !t.NameFixed {
		suggested := nameFromResponse(resp, t.URL)
		if suggested != t.Name {
			name = m.reserveName(j.id, t.Owner, t.Folder, j.folder, suggested, t.Conflict)
		}
	}
	validator := validatorOf(resp)
	j.update(func(t *Task) {
		t.Name = name
		t.Size = size
		t.Resumable = resumable
		t.Validator = validator
		t.Segments = nil
		t.Done = 0
	})
	j.rs.size.Store(size)
	j.rs.done.Store(0)
	if size > 0 && !j.folder.HaveSpace(size) {
		resp.Body.Close()
		return permanent("There is not enough space in your storage quota for this file")
	}
	if name != t.Name {
		partial, err = j.partialPath(name)
		if err != nil {
			resp.Body.Close()
			return err
		}
	}
	f, err := openPartial(partial, true, size)
	if err != nil {
		resp.Body.Close()
		return err
	}

	if !resumable {
		j.rs.setPhase(PhaseDownloading)
		j.rs.setConns(1)
		pos, err := j.streamCopy(ctx, resp.Body, func() { resp.Body.Close() }, f, 0, 0)
		resp.Body.Close()
		j.rs.setConns(0)
		if err == nil && size >= 0 && pos != size {
			err = io.ErrUnexpectedEOF
		}
		if err != nil {
			f.Close()
			return httpError(ctx, err)
		}
		f.Truncate(pos)
		j.rs.size.Store(pos)
		j.update(func(t *Task) {
			t.Size = pos
			t.Done = pos
		})
		if err := f.Sync(); err != nil {
			f.Close()
			return err
		}
		f.Close()
		return m.httpComplete(j, partial)
	}

	err = m.httpSegments(ctx, j, client, f, []Segment{{Start: 0, End: size - 1}}, resp.Body)
	f.Close()
	if err != nil {
		return err
	}
	return m.httpComplete(j, partial)
}

// httpComplete checks and places a finished file.
func (m *Manager) httpComplete(j *job, partial string) error {
	if err := j.verify(partial); err != nil {
		return err
	}
	return j.place(partial)
}

// httpError turns a transport error into the error the task shows.
func httpError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var be *netguard.BlockedAddressError
	if errors.As(err, &be) {
		return be
	}
	return err
}

/*
	Multi connection download
*/

// liveSeg is a range being downloaded. end can shrink when another
// connection takes over its second half.
type liveSeg struct {
	start    int64
	end      int64 //Guarded by segmentRun.mu
	done     atomic.Int64
	assigned bool //Guarded by segmentRun.mu
}

type segmentRun struct {
	j      *job
	client *http.Client
	f      *os.File
	lims   []*rate.Limiter

	mu   sync.Mutex
	segs []*liveSeg
}

func (s *segmentRun) snapshot() []Segment {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Segment, 0, len(s.segs))
	for _, seg := range s.segs {
		out = append(out, Segment{Start: seg.start, End: seg.end, Done: seg.done.Load()})
	}
	return out
}

func (s *segmentRun) total() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	var n int64
	for _, seg := range s.segs {
		n += seg.done.Load()
	}
	return n
}

// next hands a connection its next range: an unassigned unfinished one, or
// the second half of the largest range left.
func (s *segmentRun) next() *liveSeg {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, seg := range s.segs {
		if !seg.assigned && seg.start+seg.done.Load() <= seg.end {
			seg.assigned = true
			return seg
		}
	}
	var largest *liveSeg
	var largestLeft int64
	for _, seg := range s.segs {
		left := seg.end - (seg.start + seg.done.Load()) + 1
		if seg.assigned && left > largestLeft {
			largest, largestLeft = seg, left
		}
	}
	if largest == nil || largestLeft < 2*minSplit {
		return nil
	}
	pos := largest.start + largest.done.Load()
	mid := pos + largestLeft/2
	mid -= mid % (64 << 10) //Keep ranges aligned for the disk
	if mid <= pos {
		return nil
	}
	stolen := &liveSeg{start: mid, end: largest.end, assigned: true}
	largest.end = mid - 1
	s.segs = append(s.segs, stolen)
	return stolen
}

// release lets another connection pick up a range this one gave up on.
func (s *segmentRun) release(seg *liveSeg) {
	s.mu.Lock()
	seg.assigned = false
	s.mu.Unlock()
}

// left returns the position to write next and how many bytes are left.
func (s *segmentRun) left(seg *liveSeg) (int64, int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pos := seg.start + seg.done.Load()
	return pos, seg.end - pos + 1
}

func (m *Manager) httpSegments(parent context.Context, j *job, client *http.Client, f *os.File, segments []Segment, first io.ReadCloser) error {
	t := j.snapshot()
	run := &segmentRun{j: j, client: client, f: f, lims: m.limiters(t.Owner)}
	for _, s := range segments {
		seg := &liveSeg{start: s.Start, end: s.End}
		seg.done.Store(s.Done)
		run.segs = append(run.segs, seg)
	}
	j.rs.done.Store(run.total())
	j.rs.mu.Lock()
	j.rs.segments = run.snapshot
	j.rs.mu.Unlock()
	defer func() {
		j.rs.mu.Lock()
		j.rs.segments = nil
		j.rs.mu.Unlock()
	}()
	j.rs.setPhase(PhaseDownloading)

	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	conns := t.Connections
	if conns < 1 {
		conns = 1
	}
	var active atomic.Int32
	var wg sync.WaitGroup
	var errOnce sync.Once
	var firstErr error
	var errMu sync.Mutex
	var lastErr error
	fail := func(err error) {
		errOnce.Do(func() {
			firstErr = err
			cancel()
		})
	}
	worker := func(seg *liveSeg, body io.ReadCloser) {
		defer wg.Done()
		j.rs.setConns(int(active.Add(1)))
		defer func() { j.rs.setConns(int(active.Add(-1))) }()
		for {
			if seg == nil {
				seg = run.next()
				if seg == nil {
					return
				}
			}
			if err := run.fetch(ctx, seg, body); err != nil {
				run.release(seg)
				errMu.Lock()
				lastErr = err
				errMu.Unlock()
				//Many servers refuse connections over their own limit: the
				//other connections pick this range up. Only the last one
				//standing, or a file that changed, ends the download.
				if errors.Is(err, errRemoteChanged) || ctx.Err() != nil || active.Load() <= 1 {
					fail(err)
				}
				return
			}
			body = nil
			seg = nil
		}
	}

	//Save the ranges every few seconds so a crash loses little
	saveDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(checkpointEvery)
		defer ticker.Stop()
		for {
			select {
			case <-saveDone:
				return
			case <-ticker.C:
				f.Sync()
				snap, total := run.snapshot(), run.total()
				j.update(func(t *Task) {
					t.Segments = snap
					t.Done = total
				})
			}
		}
	}()

	if first != nil {
		seg := run.next()
		wg.Add(1)
		go worker(seg, first)
		conns--
	}
	for i := 0; i < conns; i++ {
		seg := run.next()
		if seg == nil {
			break
		}
		wg.Add(1)
		go worker(seg, nil)
		//Open the connections one after another, not all in the same instant
		select {
		case <-ctx.Done():
		case <-time.After(150 * time.Millisecond):
		}
	}
	wg.Wait()
	close(saveDone)

	f.Sync()
	snap, total := run.snapshot(), run.total()
	j.rs.done.Store(total)
	j.update(func(t *Task) {
		t.Segments = snap
		t.Done = total
	})
	if err := parent.Err(); err != nil {
		return err
	}
	if firstErr != nil {
		return httpError(parent, firstErr)
	}
	if total != t.Size {
		errMu.Lock()
		defer errMu.Unlock()
		if lastErr != nil {
			return lastErr
		}
		return fmt.Errorf("The download ended at %d of %d bytes", total, t.Size)
	}
	return nil
}

// fetch downloads one range, retrying with back off. body, when given, is an
// answer that already covers the range from its start.
func (s *segmentRun) fetch(ctx context.Context, seg *liveSeg, body io.ReadCloser) error {
	t := s.j.snapshot()
	var lastErr error
	for attempt := 0; attempt < segmentTries; attempt++ {
		if attempt > 0 {
			delay := time.Duration(1<<uint(attempt-1)) * time.Second
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
		}
		pos, left := s.left(seg)
		if left <= 0 {
			if body != nil {
				body.Close()
			}
			return nil
		}
		if body == nil {
			b, err := s.open(ctx, &t, pos, pos+left-1)
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if errors.Is(err, errRemoteChanged) || isPermanent(err) {
					return err
				}
				lastErr = err
				continue
			}
			body = b
		}
		err := s.copy(ctx, seg, body)
		body.Close()
		body = nil
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if isPermanent(err) {
			return err
		}
		lastErr = err
	}
	return lastErr
}

// open requests one range and checks the answer is that range.
func (s *segmentRun) open(ctx context.Context, t *Task, start, end int64) (io.ReadCloser, error) {
	req, err := httpRequest(ctx, t, start, end)
	if err != nil {
		return nil, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusPartialContent:
		gotStart, _, total, ok := contentRange(resp.Header.Get("Content-Range"))
		if !ok || gotStart != start || (total >= 0 && total != t.Size) {
			resp.Body.Close()
			return nil, errRemoteChanged
		}
		return resp.Body, nil
	case http.StatusOK:
		//If-Range did not match, or ranges are no longer honoured
		resp.Body.Close()
		return nil, errRemoteChanged
	}
	resp.Body.Close()
	return nil, &httpStatusError{code: resp.StatusCode, status: resp.Status}
}

// copy reads a range into the file until the range (which may shrink) is
// complete.
func (s *segmentRun) copy(ctx context.Context, seg *liveSeg, body io.ReadCloser) error {
	var once sync.Once
	var stalled atomic.Bool
	closeBody := func() { once.Do(func() { body.Close() }) }
	timer := time.AfterFunc(stallTimeout, func() {
		stalled.Store(true)
		closeBody()
	})
	defer timer.Stop()
	stop := context.AfterFunc(ctx, closeBody)
	defer stop()

	buf := make([]byte, readBuffer)
	for {
		_, left := s.left(seg)
		if left <= 0 {
			return nil
		}
		want := int64(len(buf))
		if left < want {
			want = left
		}
		n, readErr := body.Read(buf[:want])
		if n > 0 {
			timer.Reset(stallTimeout)
			if err := waitLimit(ctx, s.lims, n); err != nil {
				return err
			}
			//Another connection may have taken over the end of this range
			//while this one was reading
			pos, left := s.left(seg)
			if int64(n) > left {
				n = int(left)
			}
			if n > 0 {
				if _, err := s.f.WriteAt(buf[:n], pos); err != nil {
					return permanent("Cannot write the file: " + err.Error())
				}
				seg.done.Add(int64(n))
				s.j.rs.done.Add(int64(n))
			}
		}
		if readErr != nil {
			if _, left := s.left(seg); left <= 0 {
				return nil
			}
			if stalled.Load() {
				return errStalled
			}
			if readErr == io.EOF {
				return io.ErrUnexpectedEOF
			}
			return readErr
		}
	}
}

// fetchTorrentFile downloads a .torrent file from a web link.
func (m *Manager) fetchTorrentFile(ctx context.Context, owner string, link string, headers map[string]string) ([]byte, error) {
	client := m.newHTTPClient(m.host.IsAdmin(owner))
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	t := &Task{URL: link, Headers: headers}
	req, err := httpRequest(ctx, t, -1, -1)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, httpError(ctx, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &httpStatusError{code: resp.StatusCode, status: resp.Status}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxTorrentGet+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxTorrentGet {
		return nil, permanent("This .torrent file is too large")
	}
	return data, nil
}
