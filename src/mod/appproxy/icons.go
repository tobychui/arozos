package appproxy

import (
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"imuslab.com/arozos/mod/utils"
)

/*
	icons.go

	Icons of apps that come from an app store. The store itself is only open to
	administrators, while everyone who may open an app sees its icon, so a copy
	is kept here.
*/

// iconExtensions are the picture types that are kept, by content type
var iconExtensions = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp",
	"image/x-icon": ".ico", "image/avif": ".avif", "image/svg+xml": ".svg",
}

// SaveIcon keeps the icon of an app and returns the path to use as its Icon
func (m *Manager) SaveIcon(slug string, contentType string, content []byte) (string, error) {
	extension := iconExtensions[contentType]
	if m.opts.IconDir == "" || extension == "" || !ValidSlug(slug) {
		return "", errors.New("This icon cannot be used")
	}
	if err := os.MkdirAll(m.opts.IconDir, 0755); err != nil {
		return "", err
	}
	m.removeIcon(slug)
	if err := os.WriteFile(filepath.Join(m.opts.IconDir, slug+extension), content, 0644); err != nil {
		return "", err
	}
	//The time makes browsers fetch a new icon
	return "system/appproxy/icon?" + url.Values{"slug": {slug}, "v": {strconv.FormatInt(time.Now().Unix(), 36)}}.Encode(), nil
}

// removeIcon deletes the icon of an app, if there is one
func (m *Manager) removeIcon(slug string) {
	if m.opts.IconDir == "" || !ValidSlug(slug) {
		return
	}
	for _, extension := range iconExtensions {
		os.Remove(filepath.Join(m.opts.IconDir, slug+extension))
	}
}

// HandleIcon serves the icon of an app the user may open
func (m *Manager) HandleIcon(w http.ResponseWriter, r *http.Request) {
	slug, _ := utils.GetPara(r, "slug")
	ep, ok := m.Get(slug)
	if !ok || m.opts.IconDir == "" || !ep.CanAccess(m.opts.ResolveUser(w, r)) {
		http.NotFound(w, r)
		return
	}
	for contentType, extension := range iconExtensions {
		content, err := os.ReadFile(filepath.Join(m.opts.IconDir, ep.Slug+extension))
		if err != nil {
			continue
		}
		header := w.Header()
		header.Set("Content-Type", contentType)
		header.Set("X-Content-Type-Options", "nosniff")
		//An SVG opened on its own must not run scripts as this server
		header.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
		header.Set("Cache-Control", "private, max-age=604800")
		header.Set("Content-Length", strconv.Itoa(len(content)))
		w.Write(content)
		return
	}
	http.NotFound(w, r)
}
