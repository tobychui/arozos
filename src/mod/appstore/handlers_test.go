package appstore

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var (
	pngImage = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	svgImage = []byte("<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>")
)

func TestImageType(t *testing.T) {
	cases := []struct {
		name    string
		content string
		want    string
	}{
		{"png", string(pngImage), "image/png"},
		{"svg", string(svgImage), svgContentType},
		{"svg with a mark and a comment", "\xef\xbb\xbf<!-- logo --><SVG></SVG>", svgContentType},
		{"avif", "\x00\x00\x00\x20ftypavif\x00\x00", "image/avif"},
		{"page", "<!DOCTYPE html><html><body><svg></svg></body></html>", ""},
		{"page without a doctype", "<html><svg></svg></html>", ""},
		{"text", "hello <svg>", ""},
		{"empty", "", ""},
	}
	for _, c := range cases {
		if got := imageType([]byte(c.content)); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestZipImageName(t *testing.T) {
	cases := map[string]string{
		"icon.png":   "r/Apps/A/icon.png",
		"./icon.png": "r/Apps/A/icon.png",
		"https://cdn.example.com/gh/x/store@main/Apps/A/icon.png?v=2": "r/Apps/A/icon.png",
		"https://cdn.example.com/Apps/B/icon.png":                     "",
		"https://cdn.example.com/icon.png":                            "",
		"../B/icon.png":                                               "",
		"sub/icon.png":                                                "",
		"":                                                            "",
	}
	for address, want := range cases {
		if got := zipImageName("r/", "A", address); got != want {
			t.Errorf("%q: %q, want %q", address, got, want)
		}
	}
}

func TestImages(t *testing.T) {
	requests := map[string]int{}
	pictures := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests[r.URL.Path]++
		switch r.URL.Path {
		case "/logo.svg":
			w.Write(svgImage)
		case "/page.png":
			w.Write([]byte("<html>not a picture</html>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer pictures.Close()
	content := makeZip(t,
		"Apps/Zip/docker-compose.yml", simpleApp("zip", "  icon: https://cdn.example.com/x/Apps/Zip/icon.png\n"),
		"Apps/Zip/icon.png", string(pngImage),
		"Apps/Web/docker-compose.yml", simpleApp("web", "  icon: "+pictures.URL+"/logo.svg\n  screenshot_link:\n    - "+pictures.URL+"/page.png\n    - "+pictures.URL+"/missing.png\n"),
		"Apps/None/docker-compose.yml", simpleApp("none", ""),
	)
	m := newTestManager(t, newMemStore())
	id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) { w.Write(content) })
	refresh(t, m, id)

	get := func(query string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		m.HandleImage(recorder, httptest.NewRequest(http.MethodGet, "/image?source="+id+"&"+query, nil))
		return recorder
	}
	if r := get("app=zip&kind=icon"); r.Code != 200 || r.Header().Get("Content-Type") != "image/png" {
		t.Errorf("icon in the zip: %d %s", r.Code, r.Header().Get("Content-Type"))
	}
	for i := 0; i < 2; i++ {
		r := get("app=web&kind=icon")
		if r.Code != 200 || r.Body.String() != string(svgImage) || r.Header().Get("Content-Type") != svgContentType {
			t.Fatalf("icon on the web: %d %s", r.Code, r.Header().Get("Content-Type"))
		}
		if !strings.Contains(r.Header().Get("Content-Security-Policy"), "sandbox") || r.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("an SVG could run scripts: %v", r.Header())
		}
	}
	for _, query := range []string{
		"app=web&kind=screenshot&index=0", "app=web&kind=screenshot&index=0",
		"app=web&kind=screenshot&index=1", "app=web&kind=screenshot&index=1",
		"app=web&kind=screenshot&index=2", "app=web&kind=screenshot&index=-1", "app=web&kind=screenshot&index=x",
		"app=none&kind=icon", "app=nothing&kind=icon", "app=web&kind=other",
	} {
		if r := get(query); r.Code != http.StatusNotFound {
			t.Errorf("%s: %d", query, r.Code)
		}
	}
	for path, count := range requests {
		if count != 1 {
			t.Errorf("%s was asked for %d times", path, count)
		}
	}

	//Pictures nothing refers to any more are deleted, the others stay
	stale := filepath.Join(m.images.dir, "stale")
	if err := os.WriteFile(stale, pngImage, 0644); err != nil {
		t.Fatal(err)
	}
	m.pruneImages()
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Error("an unused picture was kept")
	}
	if get("app=web&kind=icon"); requests["/logo.svg"] != 1 {
		t.Error("a picture in use was deleted")
	}
}

func TestImagesStayOutOfTheLocalNetwork(t *testing.T) {
	reached := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = true
		w.Write(pngImage)
	}))
	defer server.Close()
	cache := newImageCache(t.TempDir(), newTransport(false))
	for _, address := range []string{server.URL + "/a.png", "file:///a.png", "//a.png", "a.png"} {
		if _, err := cache.get(address); err == nil || reached {
			t.Errorf("fetched %s", address)
		}
	}
}

func TestHandlers(t *testing.T) {
	content := makeZip(t,
		"Apps/NotePad/docker-compose.yml", noteApp,
		"Apps/Arm/docker-compose.yml", simpleApp("arm-only", "  architectures: [arm64]\n"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(content) }))
	defer server.Close()
	m := newTestManager(t, newMemStore())
	call := func(handler http.HandlerFunc, method string, values url.Values) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, "/x", strings.NewReader(values.Encode()))
		if method == http.MethodGet {
			request = httptest.NewRequest(method, "/x?"+values.Encode(), nil)
		}
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		recorder := httptest.NewRecorder()
		handler(recorder, request)
		return recorder
	}

	//Every handler that changes something needs a POST with a token
	for name, handler := range map[string]http.HandlerFunc{
		"add": m.HandleSourceAdd, "remove": m.HandleSourceRemove, "enable": m.HandleSourceEnable,
		"refresh": m.HandleSourceRefresh, "settings": m.HandleSettings,
	} {
		values := url.Values{"url": {server.URL}, "id": {"x"}, "enabled": {"true"}, "autorefresh": {"true"}, "csrft": {"bad"}}
		if r := call(handler, http.MethodPost, values); r.Code != http.StatusUnauthorized {
			t.Errorf("%s without a valid token: %d %s", name, r.Code, r.Body)
		}
		values.Set("csrft", "good")
		if r := call(handler, http.MethodGet, values); r.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s as GET: %d %s", name, r.Code, r.Body)
		}
	}
	if len(m.Sources()) != 0 || m.Settings().AutoRefresh {
		t.Fatal("a refused request changed something")
	}

	r := call(m.HandleSourceAdd, http.MethodPost, url.Values{"csrft": {"good"}, "url": {server.URL + "/a.zip"}})
	added := struct{ ID string }{}
	if err := json.Unmarshal(r.Body.Bytes(), &added); err != nil || added.ID == "" {
		t.Fatalf("add: %s", r.Body)
	}
	info := Info{}
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if err := json.Unmarshal(call(m.HandleInfo, http.MethodGet, nil).Body.Bytes(), &info); err != nil {
			t.Fatal(err)
		}
		if len(info.Sources) == 1 && !info.Sources[0].Refreshing {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("the download does not end: %+v", info)
		}
	}
	if !info.Available || info.Architecture != "amd64" || info.Sources[0].Apps != 2 || info.Sources[0].ErrorCode != "" {
		t.Errorf("info = %+v", info)
	}

	apps := []AppInfo{}
	json.Unmarshal(call(m.HandleApps, http.MethodGet, url.Values{"lang": {"zh-tw"}}).Body.Bytes(), &apps)
	if len(apps) != 2 || apps[0].Unsupported != "architecture" || apps[1].Title != "記事本" || apps[1].Unsupported != "" {
		t.Errorf("apps = %+v", apps)
	}
	detail := AppDetail{}
	json.Unmarshal(call(m.HandleApp, http.MethodGet, url.Values{"source": {added.ID}, "app": {"com.example.notepad"}}).Body.Bytes(), &detail)
	if detail.Title != "Note Pad" || detail.Screenshots != 2 || len(detail.Tips) != 2 || detail.Compose != noteApp {
		t.Errorf("detail = %+v", detail)
	}
	if r := call(m.HandleApp, http.MethodGet, url.Values{"source": {added.ID}, "app": {"none"}}); !strings.Contains(r.Body.String(), "error") {
		t.Errorf("unknown app: %s", r.Body)
	}
	if call(m.HandleSettings, http.MethodPost, url.Values{"csrft": {"good"}, "autorefresh": {"true"}}); !m.Settings().AutoRefresh {
		t.Error("the setting was not saved")
	}

	//Without Docker nothing but that fact is told
	m.opts.Available = func() bool { return false }
	if r := call(m.HandleInfo, http.MethodGet, nil); strings.Contains(r.Body.String(), server.URL) || !strings.Contains(r.Body.String(), `"Available":false`) {
		t.Errorf("info without Docker: %s", r.Body)
	}
	if r := call(m.HandleApps, http.MethodGet, nil); !strings.Contains(r.Body.String(), "error") {
		t.Errorf("apps without Docker: %s", r.Body)
	}
}
