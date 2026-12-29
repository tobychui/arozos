package origin

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCheck(t *testing.T) {
	c, err := NewChecker([]string{"HTTP://Proxy.example.com:80/", " https://nas.example.com:8443", ""})
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name    string
		method  string
		headers map[string]string
		allowed bool
	}{
		{"own page", "POST", map[string]string{"Sec-Fetch-Site": "same-origin", "Origin": "http://nas:8080"}, true},
		{"own page over plain HTTP", "POST", map[string]string{"Origin": "http://nas:8080"}, true},
		{"a program", "POST", nil, true},
		{"a link from elsewhere", "GET", map[string]string{"Sec-Fetch-Site": "cross-site"}, true},

		{"another website", "POST", map[string]string{"Sec-Fetch-Site": "cross-site", "Origin": "https://evil.example"}, false},
		{"another website over plain HTTP", "POST", map[string]string{"Origin": "http://evil.example"}, false},
		{"another port", "POST", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": "http://nas:9000"}, false},
		{"another port over plain HTTP", "POST", map[string]string{"Origin": "http://nas:9000"}, false},
		{"a page without an origin", "POST", map[string]string{"Origin": "null"}, false},
		{"other methods", "PUT", map[string]string{"Origin": "http://evil.example"}, false},

		{"own WebSocket", "GET", map[string]string{"Upgrade": "websocket", "Origin": "http://nas:8080"}, true},
		{"own WebSocket, told by the browser", "GET", map[string]string{"Upgrade": "websocket", "Sec-Fetch-Site": "same-origin", "Origin": "https://cloud.example"}, true},
		{"own WebSocket seen as another scheme", "GET", map[string]string{"Upgrade": "websocket", "Sec-Fetch-Site": "cross-site", "Origin": "http://nas:8080"}, true},
		{"own WebSocket behind a proxy", "GET", map[string]string{"Upgrade": "websocket", "Origin": "https://cloud.example", "X-Forwarded-Host": "cloud.example"}, true},
		{"WebSocket of a program", "GET", map[string]string{"Upgrade": "websocket"}, true},
		{"WebSocket of another port", "GET", map[string]string{"Upgrade": "WebSocket", "Origin": "http://nas:9000"}, false},
		{"WebSocket of another website", "GET", map[string]string{"Upgrade": "websocket", "Sec-Fetch-Site": "cross-site", "Origin": "https://evil.example"}, false},
		{"WebSocket of a trusted address", "GET", map[string]string{"Upgrade": "websocket", "Origin": "http://proxy.example.com"}, true},

		{"behind a proxy", "POST", map[string]string{"Origin": "http://cloud.example", "X-Forwarded-Host": "cloud.example"}, true},
		{"behind two proxies", "POST", map[string]string{"Origin": "http://cloud.example", "X-Forwarded-Host": "Cloud.example, inner:80"}, true},
		{"another website behind a proxy", "POST", map[string]string{"Origin": "http://evil.example", "X-Forwarded-Host": "cloud.example"}, false},
		{"another website, told by the browser", "POST", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": "http://cloud.example", "X-Forwarded-Host": "cloud.example"}, false},
		{"no origin and no forwarded host", "POST", map[string]string{"Origin": "null", "X-Forwarded-Host": ""}, false},

		{"a trusted address", "POST", map[string]string{"Origin": "http://proxy.example.com"}, true},
		{"a trusted address with a port", "POST", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": "https://nas.example.com:8443"}, true},
		{"a trusted host on another port", "POST", map[string]string{"Origin": "http://proxy.example.com:81"}, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			r := httptest.NewRequest(test.method, "/system/ajgi/interface", http.NoBody)
			r.Host = "nas:8080"
			for name, value := range test.headers {
				r.Header.Set(name, value)
			}
			err := c.Check(r)
			if r.Method != test.method || r.Header.Get("Sec-Fetch-Site") != test.headers["Sec-Fetch-Site"] {
				t.Error("the request was changed")
			}
			if test.allowed && err != nil {
				t.Errorf("refused: %v", err)
			}
			if !test.allowed && !errors.Is(err, ErrForeign) {
				t.Errorf("got %v, want ErrForeign", err)
			}
		})
	}
}

func TestNewCheckerReportsBadAddresses(t *testing.T) {
	for _, address := range []string{"nas.example.com", "ftp://nas", "http://", "http://nas/path", "http://a:b@nas", "*"} {
		c, err := NewChecker([]string{address, "http://good.example"})
		if err == nil {
			t.Errorf("%q was accepted", address)
		}
		r := httptest.NewRequest("POST", "/", http.NoBody)
		r.Header.Set("Origin", "http://good.example")
		if c.Check(r) != nil {
			t.Errorf("the address after %q is not trusted", address)
		}
	}
}

func TestGuard(t *testing.T) {
	t.Cleanup(func() { SetTrusted(nil) })
	if err := SetTrusted([]string{"http://proxy.example.com", "not an origin"}); err == nil {
		t.Error("an address that cannot be used was not reported")
	}
	handler := Guard(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })
	for from, want := range map[string]int{
		"":                         http.StatusAccepted,
		"http://nas:8080":          http.StatusAccepted,
		"http://proxy.example.com": http.StatusAccepted,
		"http://nas:9000":          http.StatusForbidden,
	} {
		r := httptest.NewRequest("POST", "/system/auth/register", http.NoBody)
		r.Host = "nas:8080"
		if from != "" {
			r.Header.Set("Origin", from)
		}
		w := httptest.NewRecorder()
		handler(w, r)
		if w.Code != want {
			t.Errorf("a page of %q got %d, want %d", from, w.Code, want)
		}
	}
}
