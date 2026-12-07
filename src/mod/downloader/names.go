package downloader

import (
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxNameBytes = 200

// windowsReserved are device names Windows refuses as file names.
var windowsReserved = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true, "LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// sanitizeName turns a name from a server, a link or a torrent into a file
// name that is safe on every platform: no path separators, control or
// reserved characters, no trailing dots or spaces, at most 200 bytes.
func sanitizeName(name string) string {
	name = strings.ToValidUTF8(name, "_")
	var b strings.Builder
	for _, r := range name {
		switch {
		case r < 32 || r == 127:
			continue
		case strings.ContainsRune(`/\:*?"<>|`, r):
			b.WriteRune('_')
		case unicode.Is(unicode.Cf, r):
			//Invisible formatting characters such as right-to-left overrides
			//can disguise an extension
			continue
		default:
			b.WriteRune(r)
		}
	}
	name = strings.TrimSpace(b.String())
	name = strings.TrimRight(name, ". ")
	if name == "" || name == "." || name == ".." {
		return "download"
	}
	base := strings.ToUpper(name)
	if i := strings.Index(base, "."); i >= 0 {
		base = base[:i]
	}
	if windowsReserved[base] {
		name = "_" + name
	}
	if len(name) > maxNameBytes {
		stem, ext := splitExt(name)
		if len(ext) > 20 {
			ext = ""
		}
		stem = truncateUTF8(stem, maxNameBytes-len(ext))
		name = strings.TrimRight(stem, ". ") + ext
	}
	return name
}

// sanitizePath cleans a "/" separated relative path part by part.
func sanitizePath(parts []string) []string {
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = sanitizeName(p)
		out = append(out, p)
	}
	return out
}

func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	s = s[:max]
	for len(s) > 0 && !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}

// splitExt splits "movie.tar.gz" into "movie" and ".tar.gz", and
// "report.pdf" into "report" and ".pdf".
func splitExt(name string) (string, string) {
	ext := path.Ext(name)
	if ext == "" || ext == name {
		return name, ""
	}
	stem := strings.TrimSuffix(name, ext)
	if strings.EqualFold(path.Ext(stem), ".tar") {
		return strings.TrimSuffix(stem, path.Ext(stem)), path.Ext(stem) + ext
	}
	return stem, ext
}

// numberedName is the n-th alternative of a taken name: "name (n).ext".
func numberedName(name string, n int) string {
	stem, ext := splitExt(name)
	return stem + " (" + strconv.Itoa(n) + ")" + ext
}

// nameFromURL guesses a file name from the last part of a link's path.
func nameFromURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	p := u.Path
	if p == "" {
		p = u.Opaque
	}
	p = strings.TrimRight(p, "/")
	if p == "" {
		return ""
	}
	base := path.Base(p)
	if unescaped, err := url.PathUnescape(base); err == nil {
		base = unescaped
	}
	if base == "/" || base == "." {
		return ""
	}
	return base
}

// nameFromResponse picks the file name a server suggests: the
// Content-Disposition header, else the last part of the final URL (after
// redirects), else the original link. A name without extension gets one
// from the Content-Type.
func nameFromResponse(resp *http.Response, original string) string {
	name := ""
	if cd := resp.Header.Get("Content-Disposition"); cd != "" {
		if _, params, err := mime.ParseMediaType(cd); err == nil {
			name = params["filename"]
		}
	}
	if name == "" && resp.Request != nil && resp.Request.URL != nil {
		name = nameFromURL(resp.Request.URL.String())
	}
	if name == "" {
		name = nameFromURL(original)
	}
	if name == "" {
		name = "download"
	}
	name = path.Base(strings.ReplaceAll(name, `\`, "/"))
	if path.Ext(name) == "" {
		name += extensionForType(resp.Header.Get("Content-Type"))
	}
	return sanitizeName(name)
}

// extensionForType returns the usual extension of a MIME type, "" for none
// or for generic binary data.
func extensionForType(contentType string) string {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil || mediaType == "" || mediaType == "application/octet-stream" {
		return ""
	}
	common := map[string]string{
		"text/html":                ".html",
		"text/plain":               ".txt",
		"text/css":                 ".css",
		"text/csv":                 ".csv",
		"application/json":         ".json",
		"application/pdf":          ".pdf",
		"application/zip":          ".zip",
		"application/x-bittorrent": ".torrent",
		"application/javascript":   ".js",
		"text/javascript":          ".js",
		"application/xml":          ".xml",
		"text/xml":                 ".xml",
		"image/jpeg":               ".jpg",
		"image/png":                ".png",
		"image/gif":                ".gif",
		"image/webp":               ".webp",
		"image/svg+xml":            ".svg",
		"audio/mpeg":               ".mp3",
		"video/mp4":                ".mp4",
		"video/webm":               ".webm",
	}
	if ext, ok := common[mediaType]; ok {
		return ext
	}
	if exts, err := mime.ExtensionsByType(mediaType); err == nil && len(exts) > 0 {
		return exts[0]
	}
	return ""
}

// joinName joins a folder virtual path and a relative name.
func joinName(folder string, name string) string {
	return strings.TrimSuffix(folder, "/") + "/" + name
}
