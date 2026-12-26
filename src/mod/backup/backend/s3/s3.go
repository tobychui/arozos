// Package s3 is the backend for a bucket (or a prefix in one) on Amazon S3
// or a compatible service: MinIO, Backblaze B2, Cloudflare R2, Wasabi and
// the like.
//
// S3 has objects but no folders and no settable times, so a bucket holds
// versioned backups only; it is a backend.Store, not a Tree. An object
// appears only when its upload completes, so writes need no temporary names.
package s3

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	"github.com/aws/aws-sdk-go-v2/service/s3"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

// partSize of multipart uploads: objects up to this size go up in one
// request, bigger ones in parts held in memory.
const partSize = 8 << 20

// Store is a backend.Store over a bucket.
type Store struct {
	client *s3.Client
	up     *manager.Uploader
	tr     *http.Transport
	bucket string
	prefix string // "" or ending in "/"
}

var _ backend.Store = (*Store)(nil)

// Open connects to the bucket that cfg.Path names ("bucket/prefix"). The
// access key id is cfg.User and the secret key sec.Password. It checks the
// bucket and the keys with one request.
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (*Store, error) {
	if cfg.Kind() != remote.S3 {
		return nil, fmt.Errorf("s3: not an S3 location: %s", cfg.Scheme)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if cfg.User == "" || sec.Password == "" {
		return nil, errors.New("give the access key id and the secret key")
	}
	bucket, prefix := cfg.Split()
	if prefix != "" {
		prefix += "/"
	}
	region := cfg.Region
	if region == "" {
		region = "us-east-1"
	}
	scheme := "http"
	if cfg.TLS() {
		scheme = "https"
	}
	tr := &http.Transport{
		DialContext:           opts.DialContext,
		TLSClientConfig:       cfg.TLSConfig(),
		TLSHandshakeTimeout:   opts.ConnectTimeout(),
		ResponseHeaderTimeout: 5 * time.Minute,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   8,
		ForceAttemptHTTP2:     true,
	}
	awsCfg := aws.Config{
		Region:      region,
		Credentials: credentials.NewStaticCredentialsProvider(cfg.User, sec.Password, ""),
		HTTPClient:  &http.Client{Transport: tr},
		// Compatible services do not all take the checksums newer SDKs
		// send by default; uploads are checked by their size and the
		// repository's own hashes.
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	}
	virtual := strings.HasSuffix(strings.ToLower(cfg.Host), ".amazonaws.com")
	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(scheme + "://" + cfg.Address())
		o.UsePathStyle = !virtual
	})
	s := &Store{
		client: client,
		tr:     tr,
		bucket: bucket,
		prefix: prefix,
		up: manager.NewUploader(client, func(u *manager.Uploader) {
			u.PartSize = partSize
			u.Concurrency = 2
		}),
	}
	if _, err := client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: aws.String(bucket)}); err != nil {
		s.Close()
		switch status(err) {
		case http.StatusNotFound:
			return nil, fmt.Errorf("the server has no bucket named %q", bucket)
		case http.StatusForbidden, http.StatusUnauthorized:
			return nil, remote.ErrAuth
		}
		return nil, s.mapErr(err)
	}
	return s, nil
}

func status(err error) int {
	var re *awshttp.ResponseError
	if errors.As(err, &re) {
		return re.HTTPStatusCode()
	}
	return 0
}

func (s *Store) mapErr(err error) error {
	var ce *remote.CertificateError
	if errors.As(err, &ce) {
		return ce
	}
	return err
}

func (s *Store) key(name string) string { return s.prefix + name }

func notExist(name string) error {
	return fmt.Errorf("%s: %w", name, backend.ErrNotExist)
}

// Stat describes an object.
func (s *Store) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := backend.ValidName(name); err != nil {
		return backend.Info{}, err
	}
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(s.key(name))})
	if err != nil {
		if status(err) == http.StatusNotFound {
			return backend.Info{}, notExist(name)
		}
		return backend.Info{}, s.mapErr(err)
	}
	info := backend.Info{Name: name, Size: aws.ToInt64(out.ContentLength)}
	if out.LastModified != nil {
		info.ModTime = *out.LastModified
	}
	return info, nil
}

// Get reads a range of an object.
func (s *Store) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := backend.ValidName(name); err != nil {
		return nil, err
	}
	if off < 0 || length < -1 {
		return nil, fmt.Errorf("get %s: %w", name, backend.ErrRange)
	}
	empty := func() (io.ReadCloser, error) {
		info, err := s.Stat(ctx, name)
		if err != nil {
			return nil, err
		}
		n, err := backend.CheckRange(info.Size, off, length)
		if err != nil {
			return nil, fmt.Errorf("get %s [%d, %d) of %d bytes: %w", name, off, off+length, info.Size, err)
		}
		if n != 0 {
			return nil, fmt.Errorf("get %s: the object changed while it was read", name)
		}
		return io.NopCloser(strings.NewReader("")), nil
	}
	if length == 0 {
		return empty()
	}
	in := &s3.GetObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(s.key(name))}
	if off > 0 || length > 0 {
		r := fmt.Sprintf("bytes=%d-", off)
		if length > 0 {
			r += strconv.FormatInt(off+length-1, 10)
		}
		in.Range = aws.String(r)
	}
	out, err := s.client.GetObject(ctx, in)
	if err != nil {
		switch status(err) {
		case http.StatusNotFound:
			return nil, notExist(name)
		case http.StatusRequestedRangeNotSatisfiable:
			return empty()
		}
		return nil, s.mapErr(err)
	}
	total := aws.ToInt64(out.ContentLength)
	if in.Range != nil {
		t, ok := totalOf(aws.ToString(out.ContentRange))
		if !ok {
			// Ranges ignored: the whole object came back.
			if off > 0 {
				if _, err := io.CopyN(io.Discard, out.Body, off); err != nil {
					out.Body.Close()
					return nil, err
				}
			}
		}
		if ok {
			total = t
		}
	}
	n, err := backend.CheckRange(total, off, length)
	if err != nil {
		out.Body.Close()
		return nil, fmt.Errorf("get %s [%d, %d) of %d bytes: %w", name, off, off+length, total, err)
	}
	return &body{rc: out.Body, left: n, name: name}, nil
}

// totalOf reads the size from a Content-Range such as "bytes 3-6/10".
func totalOf(cr string) (int64, bool) {
	_, total, ok := strings.Cut(cr, "/")
	if !ok || total == "*" {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimSpace(total), 10, 64)
	return n, err == nil
}

// body yields exactly the range, failing if the server sends less.
type body struct {
	rc   io.ReadCloser
	left int64
	name string
}

func (b *body) Read(p []byte) (int, error) {
	if b.left <= 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > b.left {
		p = p[:b.left]
	}
	n, err := b.rc.Read(p)
	b.left -= int64(n)
	if err == io.EOF && b.left > 0 {
		return n, fmt.Errorf("read %s: %w", b.name, io.ErrUnexpectedEOF)
	}
	if b.left == 0 && err == nil {
		err = io.EOF
	}
	return n, err
}

func (b *body) Close() error { return b.rc.Close() }

// Put uploads an object, in one request or in parts. It becomes visible
// only when complete.
func (s *Store) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	src := remote.NewExactReader(backend.ContextReader(ctx, r), size)
	_, err := s.up.Upload(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(s.key(name)),
		Body:        src,
		ContentType: aws.String("application/octet-stream"),
	})
	if err == nil {
		if err = src.Check(); err != nil {
			// Never expected: the reader fails before the last part.
			_ = s.Delete(context.WithoutCancel(ctx), name)
		}
	}
	if err != nil {
		if rerr := src.Err(); rerr != nil {
			err = rerr
		}
		return fmt.Errorf("put %s: %w", name, s.mapErr(err))
	}
	return nil
}

// Delete removes an object; a missing one is not an error.
func (s *Store) Delete(ctx context.Context, name string) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(s.key(name))})
	if err != nil && status(err) != http.StatusNotFound {
		return s.mapErr(err)
	}
	return nil
}

// List reports the objects whose names start with prefix. Objects with
// names this engine would not write (folder markers, foreign files) are
// skipped.
func (s *Store) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	if _, err := backend.ListDir(prefix); err != nil {
		return err
	}
	p := s3.NewListObjectsV2Paginator(s.client, &s3.ListObjectsV2Input{
		Bucket: aws.String(s.bucket),
		Prefix: aws.String(s.key(prefix)),
	})
	for p.HasMorePages() {
		page, err := p.NextPage(ctx)
		if err != nil {
			return s.mapErr(err)
		}
		for _, o := range page.Contents {
			name := strings.TrimPrefix(aws.ToString(o.Key), s.prefix)
			if backend.ValidName(name) != nil {
				continue
			}
			info := backend.Info{Name: name, Size: aws.ToInt64(o.Size)}
			if o.LastModified != nil {
				info.ModTime = *o.LastModified
			}
			if err := fn(info); err != nil {
				return err
			}
		}
	}
	return nil
}

// Capabilities of a bucket: ranges, nothing else.
func (s *Store) Capabilities() backend.Capabilities {
	return backend.Capabilities{RangeRead: true}
}

// Close releases idle connections.
func (s *Store) Close() error {
	s.tr.CloseIdleConnections()
	return nil
}
