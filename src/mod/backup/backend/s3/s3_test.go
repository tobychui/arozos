package s3

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

const (
	testKeyID  = "AKIDTEST"
	testSecret = "secret-key"
	testBucket = "backups"
)

// fakeS3 answers the requests the store makes, path style: objects, ranges,
// multipart uploads and paged listings (three keys a page, to exercise
// paging). It checks the access key id but not the signature.
type fakeS3 struct {
	mu        sync.Mutex
	objects   map[string][]byte
	modified  map[string]time.Time
	uploads   map[string]map[int][]byte
	nextID    int
	multipart int // completed multipart uploads
}

func newFake() *fakeS3 {
	return &fakeS3{objects: map[string][]byte{}, modified: map[string]time.Time{}, uploads: map[string]map[int][]byte{}}
}

func s3Error(w http.ResponseWriter, code int, name string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(code)
	fmt.Fprintf(w, "<Error><Code>%s</Code><Message>%s</Message></Error>", name, name)
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !strings.Contains(r.Header.Get("Authorization"), "Credential="+testKeyID+"/") {
		s3Error(w, http.StatusForbidden, "InvalidAccessKeyId")
		return
	}
	bucket, key, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if bucket != testBucket {
		s3Error(w, http.StatusNotFound, "NoSuchBucket")
		return
	}
	q := r.URL.Query()
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case key == "" && r.Method == http.MethodHead:
		w.WriteHeader(http.StatusOK)
	case key == "" && q.Get("list-type") == "2":
		f.list(w, q.Get("prefix"), q.Get("continuation-token"))
	case r.Method == http.MethodPost && q.Has("uploads"):
		f.nextID++
		id := strconv.Itoa(f.nextID)
		f.uploads[id] = map[int][]byte{}
		fmt.Fprintf(w, "<InitiateMultipartUploadResult><Bucket>%s</Bucket><Key>%s</Key><UploadId>%s</UploadId></InitiateMultipartUploadResult>", bucket, key, id)
	case r.Method == http.MethodPut && q.Has("uploadId"):
		parts, ok := f.uploads[q.Get("uploadId")]
		if !ok {
			s3Error(w, http.StatusNotFound, "NoSuchUpload")
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			s3Error(w, http.StatusBadRequest, "IncompleteBody")
			return
		}
		n, _ := strconv.Atoi(q.Get("partNumber"))
		parts[n] = data
		w.Header().Set("ETag", fmt.Sprintf(`"part%d"`, n))
	case r.Method == http.MethodPost && q.Has("uploadId"):
		parts, ok := f.uploads[q.Get("uploadId")]
		if !ok {
			s3Error(w, http.StatusNotFound, "NoSuchUpload")
			return
		}
		var nums []int
		for n := range parts {
			nums = append(nums, n)
		}
		sort.Ints(nums)
		var all []byte
		for _, n := range nums {
			all = append(all, parts[n]...)
		}
		delete(f.uploads, q.Get("uploadId"))
		f.objects[key], f.modified[key] = all, time.Now()
		f.multipart++
		fmt.Fprintf(w, "<CompleteMultipartUploadResult><Bucket>%s</Bucket><Key>%s</Key><ETag>\"x\"</ETag></CompleteMultipartUploadResult>", bucket, key)
	case r.Method == http.MethodDelete && q.Has("uploadId"):
		delete(f.uploads, q.Get("uploadId"))
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPut:
		data, err := io.ReadAll(r.Body)
		if err != nil || int64(len(data)) != r.ContentLength {
			// An interrupted upload never becomes an object.
			s3Error(w, http.StatusBadRequest, "IncompleteBody")
			return
		}
		f.objects[key], f.modified[key] = data, time.Now()
		w.Header().Set("ETag", `"x"`)
	case r.Method == http.MethodDelete:
		delete(f.objects, key)
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodHead || r.Method == http.MethodGet:
		data, ok := f.objects[key]
		if !ok {
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			s3Error(w, http.StatusNotFound, "NoSuchKey")
			return
		}
		w.Header().Set("Last-Modified", f.modified[key].UTC().Format(http.TimeFormat))
		start, end, ranged := int64(0), int64(len(data))-1, false
		if rg := r.Header.Get("Range"); rg != "" && r.Method == http.MethodGet {
			ranged = true
			a, b, _ := strings.Cut(strings.TrimPrefix(rg, "bytes="), "-")
			start, _ = strconv.ParseInt(a, 10, 64)
			if b != "" {
				end, _ = strconv.ParseInt(b, 10, 64)
			}
			if start >= int64(len(data)) {
				s3Error(w, http.StatusRequestedRangeNotSatisfiable, "InvalidRange")
				return
			}
			if end >= int64(len(data)) {
				end = int64(len(data)) - 1
			}
		}
		w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
		if ranged {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
			w.WriteHeader(http.StatusPartialContent)
		}
		if r.Method == http.MethodGet {
			w.Write(data[start : end+1])
		}
	default:
		s3Error(w, http.StatusNotImplemented, "NotImplemented")
	}
}

func (f *fakeS3) list(w http.ResponseWriter, prefix, token string) {
	var keys []string
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) && k > token {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	type content struct {
		Key          string
		Size         int64
		LastModified string
	}
	type result struct {
		XMLName               xml.Name `xml:"ListBucketResult"`
		Name                  string
		Prefix                string
		IsTruncated           bool
		NextContinuationToken string `xml:",omitempty"`
		Contents              []content
	}
	res := result{Name: testBucket, Prefix: prefix}
	if len(keys) > 3 {
		keys, res.IsTruncated, res.NextContinuationToken = keys[:3], true, keys[2]
	}
	for _, k := range keys {
		res.Contents = append(res.Contents, content{Key: k, Size: int64(len(f.objects[k])), LastModified: f.modified[k].UTC().Format(time.RFC3339)})
	}
	w.Header().Set("Content-Type", "application/xml")
	xml.NewEncoder(w).Encode(res)
}

func startServer(t *testing.T) (remote.Config, *fakeS3) {
	t.Helper()
	fake := newFake()
	srv := httptest.NewUnstartedServer(fake)
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.Start()
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	c := remote.Config{Scheme: "s3+http", Host: host, User: testKeyID, Path: testBucket + "/laptop"}
	fmt.Sscan(port, &c.Port)
	return c, fake
}

func openStore(t *testing.T, cfg remote.Config) *Store {
	t.Helper()
	s, err := Open(context.Background(), cfg, remote.Secret{Password: testSecret}, remote.Options{Timeout: 10 * time.Second})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestConformance(t *testing.T) {
	backendtest.RunStore(t, func(t *testing.T) backend.Store {
		cfg, _ := startServer(t)
		return openStore(t, cfg)
	})
}

// Objects bigger than a part go up in parts; the prefix keeps them apart
// from the rest of the bucket.
func TestMultipartAndPrefix(t *testing.T) {
	cfg, fake := startServer(t)
	s := openStore(t, cfg)
	ctx := context.Background()
	data := strings.Repeat("multipart!", (partSize*2+1234)/10)
	if err := s.Put(ctx, "packs/big", strings.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
	if fake.multipart != 1 {
		t.Fatalf("%d multipart uploads, want 1", fake.multipart)
	}
	if _, ok := fake.objects["laptop/packs/big"]; !ok {
		t.Fatalf("object not under the prefix: %v", keysOf(fake))
	}
	fake.objects["other/foreign"] = []byte("x")
	fake.objects["laptop/folder/"] = nil
	var names []string
	if err := s.List(ctx, "", func(i backend.Info) error { names = append(names, i.Name); return nil }); err != nil {
		t.Fatal(err)
	}
	if strings.Join(names, ",") != "packs/big" {
		t.Fatalf("List = %v, want only packs/big", names)
	}
	rc, err := s.Get(ctx, "packs/big", partSize-5, 10)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(rc)
	rc.Close()
	if string(got) != data[partSize-5:partSize+5] {
		t.Fatalf("range across parts = %q", got)
	}
}

func keysOf(f *fakeS3) []string {
	var out []string
	for k := range f.objects {
		out = append(out, k)
	}
	return out
}

func TestOpenErrors(t *testing.T) {
	cfg, _ := startServer(t)
	ctx := context.Background()
	bad := cfg
	bad.User = "WRONGKEY"
	if _, err := Open(ctx, bad, remote.Secret{Password: testSecret}, remote.Options{}); !errors.Is(err, remote.ErrAuth) {
		t.Fatalf("wrong key: %v, want ErrAuth", err)
	}
	bad = cfg
	bad.Path = "nobucket"
	if _, err := Open(ctx, bad, remote.Secret{Password: testSecret}, remote.Options{}); err == nil || !strings.Contains(err.Error(), "no bucket") {
		t.Fatalf("missing bucket: %v", err)
	}
}

func TestTotalOf(t *testing.T) {
	tests := []struct {
		in   string
		want int64
		ok   bool
	}{
		{"bytes 3-6/10", 10, true},
		{"bytes 0-0/1", 1, true},
		{"bytes */10", 10, true},
		{"bytes 0-9/*", 0, false},
		{"", 0, false},
	}
	for _, tt := range tests {
		got, ok := totalOf(tt.in)
		if got != tt.want || ok != tt.ok {
			t.Errorf("totalOf(%q) = %d, %v", tt.in, got, ok)
		}
	}
}
