package appstore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

/*
	images.go

	Icons and screenshots. A store only names their web addresses, which this
	server fetches and keeps, so that a browser does not contact dozens of
	hosts, the pictures work without internet later, and an https page has no
	http pictures in it.

	The addresses come from whoever made the store, so they are never dialled
	inside the local network, a request names the app rather than an address,
	and only real picture types are passed on. A picture that is also in the
	store zip is taken from there.
*/

const (
	maxImageSize     = 8 << 20
	maxImageFetches  = 6 //At the same time
	imageTimeout     = 25 * time.Second
	imageRetryAfter  = 15 * time.Minute //Before asking again for one that failed
	svgContentType   = "image/svg+xml"
	maxImageRedirect = 5
)

var errNoImage = errors.New("no picture")

// imageCache fetches pictures and keeps them in a folder
type imageCache struct {
	dir    string
	client *http.Client
	slots  chan struct{}
	group  singleflight.Group

	mu     sync.Mutex
	failed map[string]time.Time //By file name
}

func newImageCache(dir string, transport http.RoundTripper) *imageCache {
	return &imageCache{
		dir: dir,
		client: &http.Client{
			Transport: transport,
			Timeout:   imageTimeout,
			CheckRedirect: func(request *http.Request, via []*http.Request) error {
				if len(via) >= maxImageRedirect {
					return errors.New("too many redirects")
				}
				return nil
			},
		},
		slots:  make(chan struct{}, maxImageFetches),
		failed: map[string]time.Time{},
	}
}

// imageFileName is the name a picture is kept under
func imageFileName(address string) string {
	sum := sha256.Sum256([]byte(address))
	return hex.EncodeToString(sum[:16])
}

// imageType returns the content type of a picture a browser can show, or ""
func imageType(content []byte) string {
	switch detected := http.DetectContentType(content); detected {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/x-icon":
		return detected
	}
	if len(content) > 12 && string(content[4:8]) == "ftyp" && strings.HasPrefix(string(content[8:12]), "avi") {
		return "image/avif"
	}
	head := content
	if len(head) > 4096 {
		head = head[:4096]
	}
	head = bytes.ToLower(bytes.TrimSpace(bytes.TrimPrefix(head, []byte("\xef\xbb\xbf"))))
	if bytes.HasPrefix(head, []byte("<")) && !bytes.HasPrefix(head, []byte("<!doctype html")) &&
		!bytes.HasPrefix(head, []byte("<html")) && bytes.Contains(head, []byte("<svg")) {
		return svgContentType
	}
	return ""
}

// get returns a picture from the cache, or fetches it
func (c *imageCache) get(address string) ([]byte, error) {
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return nil, errNoImage
	}
	name := imageFileName(address)
	file := filepath.Join(c.dir, name)
	if content, err := readHead(file, maxImageSize); err == nil && len(content) > 0 {
		return content, nil
	}
	c.mu.Lock()
	failedAt, failed := c.failed[name]
	c.mu.Unlock()
	if failed && time.Since(failedAt) < imageRetryAfter {
		return nil, errNoImage
	}

	//Shared by everyone waiting for it, so it does not end with one request
	content, err, _ := c.group.Do(name, func() (interface{}, error) {
		c.slots <- struct{}{}
		defer func() { <-c.slots }()
		content, err := c.fetch(address)
		c.mu.Lock()
		defer c.mu.Unlock()
		if err != nil {
			c.failed[name] = time.Now()
			return nil, err
		}
		delete(c.failed, name)
		c.keep(file, content) //Without a copy it is fetched again next time
		return content, nil
	})
	if err != nil {
		return nil, err
	}
	return content.([]byte), nil
}

// fetch downloads a picture
func (c *imageCache) fetch(address string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), imageTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", "ArozOS")
	response, err := c.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, errNoImage
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, maxImageSize+1))
	if err != nil {
		return nil, err
	}
	if len(content) > maxImageSize {
		return nil, errTooBig
	}
	if imageType(content) == "" {
		return nil, errNoImage
	}
	return content, nil
}

// keep writes a picture to the cache folder
func (c *imageCache) keep(file string, content []byte) error {
	if err := os.MkdirAll(c.dir, 0755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(c.dir, "*.part")
	if err != nil {
		return err
	}
	_, err = temporary.Write(content)
	if closeErr := temporary.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(temporary.Name(), file)
	}
	if err != nil {
		os.Remove(temporary.Name())
	}
	return err
}

// prune deletes the pictures that are not in use and forgets past failures
func (c *imageCache) prune(inUse map[string]bool) {
	c.mu.Lock()
	c.failed = map[string]time.Time{}
	c.mu.Unlock()
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || inUse[name] {
			continue
		}
		//Leave a picture that is being written alone
		info, err := entry.Info()
		if err != nil || (strings.HasSuffix(name, ".part") && time.Since(info.ModTime()) < time.Hour) {
			continue
		}
		os.Remove(filepath.Join(c.dir, name))
	}
}

// pruneImages deletes the pictures no store mentions any more
func (m *Manager) pruneImages() {
	inUse := map[string]bool{}
	for _, source := range m.Sources() {
		catalogue := m.catalogue(source.ID)
		if catalogue == nil {
			continue
		}
		for _, app := range catalogue.Apps {
			inUse[imageFileName(app.Icon)] = true
			for _, screenshot := range app.Screenshots {
				inUse[imageFileName(screenshot)] = true
			}
		}
	}
	m.images.prune(inUse)
}

// zipImageName returns the name a picture has in the store zip: a plain file
// name, or the web address of a file in the app's own folder. "" when it can
// only be somewhere else
func zipImageName(root string, folder string, address string) string {
	if address == "" {
		return ""
	}
	prefix := root + "Apps/" + folder + "/"
	if !strings.Contains(address, "://") {
		name := strings.TrimPrefix(address, "./")
		if name == "" || strings.ContainsAny(name, "/\\") {
			return ""
		}
		return prefix + name
	}
	u, err := url.Parse(address)
	if err != nil {
		return ""
	}
	directory, name := path.Split(u.Path)
	if name == "" || !strings.HasSuffix(directory, "/Apps/"+folder+"/") {
		return ""
	}
	return prefix + name
}

// Image returns a picture of an app. kind is icon or screenshot, index counts
// the screenshots from 0
func (m *Manager) Image(sourceID string, appID string, kind string, index int) ([]byte, string, error) {
	catalogue, app, err := m.app(sourceID, appID)
	if err != nil {
		return nil, "", err
	}
	address := ""
	switch kind {
	case "icon":
		address = app.Icon
	case "screenshot":
		if index >= 0 && index < len(app.Screenshots) {
			address = app.Screenshots[index]
		}
	}
	if address == "" {
		return nil, "", errNoImage
	}

	if name := zipImageName(catalogue.root, app.Folder, address); name != "" {
		m.files.RLock()
		content, err := readZipFile(m.zipPath(sourceID), name, maxImageSize)
		m.files.RUnlock()
		if err == nil {
			if contentType := imageType(content); contentType != "" {
				return content, contentType, nil
			}
		}
	}
	content, err := m.images.get(address)
	if err != nil {
		return nil, "", err
	}
	contentType := imageType(content)
	if contentType == "" {
		return nil, "", errNoImage
	}
	return content, contentType, nil
}
