// Package webpage reads pages of the web as text: it fetches an address with
// limits on time and size, works out the character set, and turns HTML into
// compact Markdown with the menus and other page furniture left out.
//
// The caller brings the http.Client, and with it the decision which hosts may
// be reached (see mod/netguard).
package webpage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/html/charset"
)

const (
	// DefaultMaxBytes is how much of a page is read when Options sets nothing
	DefaultMaxBytes = 3 << 20
	// maxBytesLimit is the most a caller can ask for
	maxBytesLimit = 16 << 20

	userAgent = "Mozilla/5.0 (compatible; arozos-http-client/1.1)"
	accept    = "text/html,application/xhtml+xml,text/markdown;q=0.9,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5"
)

// Formats of Page.Text
const (
	FormatMarkdown = "markdown" // converted from HTML
	FormatText     = "text"     // as the server sent it
	FormatBinary   = "binary"   // not text, Text is empty
)

// Page is what an address answered
type Page struct {
	URL         string `json:"url"` // after redirects
	Ok          bool   `json:"ok"`  // status 2xx
	Status      int    `json:"status"`
	ContentType string `json:"contentType"` // without parameters
	Title       string `json:"title"`
	Description string `json:"description"`
	Format      string `json:"format"`
	Text        string `json:"text"`
	Size        int64  `json:"size"`      // bytes read, or announced for binary files; -1 when unknown
	Truncated   bool   `json:"truncated"` // the page was longer than MaxBytes
}

// Options of Read
type Options struct {
	MaxBytes int64 // 0 for DefaultMaxBytes
}

// Read fetches an http or https address with GET. A reply with any status is
// a Page; an error means there was no usable reply.
func Read(ctx context.Context, client *http.Client, address string, opt Options) (*Page, error) {
	u, err := url.Parse(strings.TrimSpace(address))
	if err != nil {
		return nil, err
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("not an http or https address: " + address)
	}
	limit := opt.MaxBytes
	if limit <= 0 {
		limit = DefaultMaxBytes
	}
	if limit > maxBytesLimit {
		limit = maxBytesLimit
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", accept)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	final := *resp.Request.URL
	final.User = nil
	page := &Page{URL: final.String(), Status: resp.StatusCode, Ok: resp.StatusCode >= 200 && resp.StatusCode < 300, Size: resp.ContentLength}

	// The first bytes tell what a server that sends no type has sent
	head := make([]byte, 512)
	n, err := io.ReadFull(resp.Body, head)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, err
	}
	head = head[:n]
	header := resp.Header.Get("Content-Type")
	page.ContentType = mediaType(header)
	if page.ContentType == "" || page.ContentType == "application/octet-stream" {
		header = http.DetectContentType(head)
		page.ContentType = mediaType(header)
	}
	if !isText(page.ContentType) || bytes.IndexByte(head, 0) >= 0 && !hasUTF16Mark(head) {
		page.Format = FormatBinary
		return page, nil
	}

	raw, err := io.ReadAll(io.LimitReader(io.MultiReader(bytes.NewReader(head), resp.Body), limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		raw = raw[:limit]
		page.Truncated = true
	}
	page.Size = int64(len(raw))
	text := decode(raw, header, page.Truncated)

	if page.ContentType != "text/html" && page.ContentType != "application/xhtml+xml" {
		page.Format = FormatText
		page.Text = strings.TrimSpace(clean(strings.ReplaceAll(text, "\r\n", "\n")))
		return page, nil
	}
	doc, err := Convert(text, &final)
	if err != nil {
		return nil, err
	}
	page.Format, page.Title, page.Description, page.Text = FormatMarkdown, doc.Title, doc.Description, doc.Text
	return page, nil
}

func mediaType(header string) string {
	t, _, err := mime.ParseMediaType(header)
	if err != nil {
		t = strings.ToLower(strings.TrimSpace(strings.SplitN(header, ";", 2)[0]))
	}
	return t
}

func isText(t string) bool {
	if strings.HasPrefix(t, "text/") || strings.HasSuffix(t, "+json") || strings.HasSuffix(t, "+xml") && t != "image/svg+xml" {
		return true
	}
	switch t {
	case "application/json", "application/xml", "application/javascript", "application/x-javascript", "application/ecmascript",
		"application/yaml", "application/x-yaml", "application/toml", "application/x-ndjson", "application/x-sh", "application/sql":
		return true
	}
	return false
}

func hasUTF16Mark(b []byte) bool {
	return bytes.HasPrefix(b, []byte{0xff, 0xfe}) || bytes.HasPrefix(b, []byte{0xfe, 0xff})
}

// decode turns the bytes of a page into UTF-8. The character set comes from
// the byte order mark, the header or the page itself; when none names it,
// text that is valid UTF-8 is taken as that.
func decode(raw []byte, header string, cut bool) string {
	enc, name, certain := charset.DetermineEncoding(raw, header)
	if name == "utf-8" || !certain && validUTF8(raw, cut) {
		return strings.ToValidUTF8(strings.TrimPrefix(string(raw), "\ufeff"), "\ufffd")
	}
	out, err := enc.NewDecoder().Bytes(raw)
	if err != nil {
		out = raw
	}
	return strings.ToValidUTF8(strings.TrimPrefix(string(out), "\ufeff"), "\ufffd")
}

// validUTF8 is utf8.Valid, also for text that was cut within a character
func validUTF8(b []byte, cut bool) bool {
	for i := 0; i == 0 || cut && i < utf8.UTFMax && i <= len(b); i++ {
		if utf8.Valid(b[:len(b)-i]) {
			return true
		}
	}
	return false
}

// clean removes characters a reader would not see: control characters, zero
// width and text direction marks, and the tag characters that can hide text.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\t':
			return r
		case r < 0x20, r >= 0x7f && r < 0xa0, r == 0xad, r == 0x200b, r == 0x200e, r == 0x200f, r >= 0x202a && r <= 0x202e,
			r >= 0x2060 && r <= 0x2069, r == 0xfeff, r >= 0xe0000 && r <= 0xe007f:
			return -1
		}
		return r
	}, s)
}
