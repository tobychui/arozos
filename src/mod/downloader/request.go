package downloader

import (
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// kindOf returns the kind of download a link starts.
func kindOf(raw string) (string, error) {
	lower := strings.ToLower(raw)
	if strings.HasPrefix(lower, "magnet:") {
		return KindTorrent, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", errors.New("This is not a valid link: " + raw)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return KindHTTP, nil
	case "ftp", "ftps":
		return KindFTP, nil
	case "sftp":
		return KindSFTP, nil
	}
	return "", errors.New("Only http, https, ftp, ftps, sftp and magnet links can be downloaded")
}

// looksLikeTorrentURL reports whether a web link points at a .torrent file.
func looksLikeTorrentURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return strings.HasSuffix(strings.ToLower(u.Path), ".torrent")
}

var hexDigest = regexp.MustCompile(`^[0-9a-f]+$`)

// parseChecksum normalises "algo:hex" (or a bare hex digest, whose length
// gives the algorithm) to "algo:hex" in lower case. "" stays "".
func parseChecksum(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return "", nil
	}
	algo, digest := "", s
	if i := strings.IndexAny(s, ":="); i > 0 {
		algo, digest = strings.TrimSpace(s[:i]), strings.TrimSpace(s[i+1:])
	}
	algo = strings.ReplaceAll(algo, "-", "")
	if !hexDigest.MatchString(digest) {
		return "", errors.New("The checksum must be written in hexadecimal")
	}
	lengths := map[string]int{"md5": 32, "sha1": 40, "sha256": 64, "sha512": 128}
	if algo == "" {
		for name, n := range lengths {
			if n == len(digest) {
				algo = name
			}
		}
		if algo == "" {
			return "", errors.New("Unknown checksum length: use MD5, SHA-1, SHA-256 or SHA-512")
		}
	}
	n, ok := lengths[algo]
	if !ok {
		return "", errors.New("Unknown checksum type " + algo + ": use MD5, SHA-1, SHA-256 or SHA-512")
	}
	if len(digest) != n {
		return "", errors.New("This " + strings.ToUpper(algo) + " checksum has the wrong length")
	}
	return algo + ":" + digest, nil
}

// checksumFile hashes a file with the algorithm of checksum ("algo:hex")
// and reports whether it matches, with the digest it found.
func checksumFile(path string, checksum string) (bool, string, error) {
	parts := strings.SplitN(checksum, ":", 2)
	if len(parts) != 2 {
		return false, "", errors.New("invalid checksum")
	}
	var h hash.Hash
	switch parts[0] {
	case "md5":
		h = md5.New()
	case "sha1":
		h = sha1.New()
	case "sha256":
		h = sha256.New()
	case "sha512":
		h = sha512.New()
	default:
		return false, "", errors.New("unknown checksum type " + parts[0])
	}
	f, err := os.Open(path)
	if err != nil {
		return false, "", err
	}
	defer f.Close()
	if _, err := io.Copy(h, f); err != nil {
		return false, "", err
	}
	got := hex.EncodeToString(h.Sum(nil))
	return got == parts[1], got, nil
}

// reservedHeaders are set by the downloader itself.
var reservedHeaders = map[string]bool{
	"Host": true, "Range": true, "If-Range": true, "Accept-Encoding": true,
	"Content-Length": true, "Transfer-Encoding": true, "Connection": true,
	"Te": true, "Upgrade": true, "Trailer": true, "Keep-Alive": true, "Proxy-Connection": true,
}

var headerToken = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

// cleanHeaders checks extra request headers: valid names, no line breaks,
// nothing the downloader manages itself.
func cleanHeaders(in map[string]string) (map[string]string, error) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > 50 {
		return nil, errors.New("Too many request headers")
	}
	out := map[string]string{}
	for k, v := range in {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		if !headerToken.MatchString(k) {
			return nil, errors.New("Invalid header name: " + k)
		}
		if strings.ContainsAny(v, "\r\n\x00") || len(v) > 8192 {
			return nil, errors.New("Invalid value for header " + k)
		}
		k = http.CanonicalHeaderKey(k)
		if reservedHeaders[k] {
			continue
		}
		out[k] = strings.TrimSpace(v)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}
