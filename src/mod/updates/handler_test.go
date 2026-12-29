package updates

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// A link must not install the binary it names
func TestUpdateDownloadIgnoresTheAddress(t *testing.T) {
	t.Chdir(t.TempDir())
	asked := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		http.NotFound(w, r)
	}))
	defer srv.Close()
	values := url.Values{"binary": {srv.URL + "/arozos"}, "webpack": {srv.URL + "/web.zip"}}.Encode() //refused after its size was asked for

	for _, target := range []string{"/?" + values, "/?ws=true&" + values} {
		w := httptest.NewRecorder()
		HandleUpdateDownloadRequest(w, httptest.NewRequest("GET", target, nil))
		if asked != 0 {
			t.Fatalf("GET %s started a download", target)
		}
	}

	r := httptest.NewRequest("POST", "/", strings.NewReader(values))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	HandleUpdateDownloadRequest(httptest.NewRecorder(), r)
	if asked == 0 {
		t.Error("the update page cannot start a download")
	}
}
