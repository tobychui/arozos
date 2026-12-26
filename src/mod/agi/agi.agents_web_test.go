package agi

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/webpage"
)

// The tool web_fetch of the Agents app (web/Agents/backend/lib/web.js)

func TestAgentsWebAddresses(t *testing.T) {
	vm := otto.New()
	src, err := os.ReadFile(filepath.Join("..", "..", "web", "Agents", "backend", "lib", "web.js"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vm.Run(string(src)); err != nil {
		t.Fatal(err)
	}
	sites := map[string]string{
		"https://Example.com/a?b=c#d": "https://Example.com/a?b=c#d example.com false",
		"example.com":                 "https://example.com example.com false",
		"example.com:8080/x":          "https://example.com:8080/x example.com:8080 false",
		" http://example.com. ":       "http://example.com. example.com false",
		"http://8.8.8.8/":             "http://8.8.8.8/ 8.8.8.8 false",
		"http://172.32.0.1/":          "http://172.32.0.1/ 172.32.0.1 false",
		"http://192.168.0.1/x":        "http://192.168.0.1/x 192.168.0.1 true",
		"http://172.16.0.1/":          "http://172.16.0.1/ 172.16.0.1 true",
		"http://127.1/":               "http://127.1/ 127.1 true",
		"http://2130706433/":          "http://2130706433/ 2130706433 true",
		"http://0x7f.0.0.1/":          "http://0x7f.0.0.1/ 0x7f.0.0.1 true",
		"http://0177.0.0.1/":          "http://0177.0.0.1/ 0177.0.0.1 true",
		"http://localhost:8080/":      "http://localhost:8080/ localhost:8080 true",
		"http://nas.local/":           "http://nas.local/ nas.local true",
		"http://[::1]/":               "http://[::1]/ [::1] true",
		"http://[2606:4700::1]/":      "http://[2606:4700::1]/ [2606:4700::1] false",
		"ftp://example.com/":          "null",
		"file:///etc/passwd":          "null",
		"javascript:alert(1)":         "null",
		"https://a@example.com/":      "null",
		"https://good.com\\@evil.com": "null",
		"https://exa mple.com/":       "null",
		"":                            "null",
	}
	for address, want := range sites {
		vm.Set("address", address)
		v, err := vm.Run(`(function () { var s = AgentWeb.site(address); return s ? s.url + " " + s.host + " " + s.local : "null"; })()`)
		if err != nil || v.String() != want {
			t.Errorf("%q: got %v %v, want %s", address, v, err, want)
		}
	}

	named := []struct {
		host, text string
		want       bool
	}{
		{"example.com", "look at https://example.com/page please", true},
		{"www.example.com", "What does Example.com say?", true},
		{"example.com", "see www.example.com.", true},
		{"example.com", "notexample.com", false},
		{"example.com", "my-example.com", false},
		{"example.com", "example.com.evil.org", false},
		{"example.com", "sub.example.com", false},
		{"example.com", "mail me@example.com", false},
		{"example.com", "example.com:8443", false},
		{"evil.org", "look at https://example.com/", false},
	}
	for _, c := range named {
		vm.Set("host", c.host)
		vm.Set("text", c.text)
		v, err := vm.Run(`AgentWeb.named(host, ["hello", text])`)
		if got, _ := v.ToBoolean(); err != nil || got != c.want {
			t.Errorf("%s in %q: got %v %v", c.host, c.text, got, err)
		}
	}
}

// webHost is a host whose web has a page for every address; opened lists
// what was read
func webHost(t *testing.T, opened *[]string) *agentsHost {
	h := newAgentsHost(t)
	h.readPage = func(url string, local bool) (*webpage.Page, error) {
		if local {
			*opened = append(*opened, "local "+url)
		} else {
			*opened = append(*opened, url)
		}
		p := &webpage.Page{URL: url, Ok: true, Status: 200, Format: webpage.FormatMarkdown, ContentType: "text/html", Title: "A page", Text: "Words of " + url}
		switch {
		case strings.Contains(url, "long"):
			p.Text = strings.Repeat("123456789\n", 4000)
		case strings.Contains(url, "missing"):
			p.Ok, p.Status, p.Text = false, 404, "Not found"
		case strings.Contains(url, "pdf"):
			p.Format, p.ContentType, p.Text, p.Size = webpage.FormatBinary, "application/pdf", "", 1234
		case strings.Contains(url, "down"):
			return nil, errors.New("connection refused")
		}
		return p, nil
	}
	return h
}

func TestAgentsWebPermission(t *testing.T) {
	cases := []struct {
		name, text, mode, url, choice string
		admin                         bool
		questions, opened             int
	}{
		{"site the user named", "read example.com", "ask", "https://example.com/deep", "deny", false, 0, 1},
		{"other site", "read example.com", "ask", "https://evil.org/?q=secret", "deny", false, 1, 0},
		{"other site, allowed", "hello", "ask", "https://other.org/", "once", false, 1, 1},
		{"other site, auto run", "hello", "auto", "https://other.org/", "deny", false, 0, 1},
		{"own network, auto run", "read http://192.168.0.1/", "auto", "http://192.168.0.1/", "deny", true, 1, 0},
		{"own network, allowed", "hello", "auto", "http://192.168.0.1/", "once", true, 1, 1},
		{"own network, not an administrator", "hello", "auto", "http://192.168.0.1/", "once", false, 0, 0},
		{"not an address", "hello", "ask", "file:///etc/passwd", "once", true, 0, 0},
	}
	for _, c := range cases {
		opened := []string{}
		h := webHost(t, &opened)
		h.admin = c.admin
		h.replies = append(h.replies, callsTool("web_fetch", obj{"url": c.url}), says("done"))
		b := &settingsBrowser{choice: c.choice}
		msgs := h.ask(obj{}, obj{"text": c.text, "mode": c.mode}, b.handle)
		lastTurn(t, msgs, "done")
		if len(b.asked) != c.questions || len(opened) != c.opened {
			t.Errorf("%s: %d questions, opened %v (%s)", c.name, len(b.asked), opened, toolText(t, msgs, 0))
		}
		if c.name == "own network, allowed" && (len(opened) != 1 || opened[0] != "local http://192.168.0.1/" || b.asked[0]["local"] != true) {
			t.Errorf("%s: opened %v", c.name, opened)
		}
	}
}

// "Allow here" is for one site
func TestAgentsWebSessionPermission(t *testing.T) {
	opened := []string{}
	h := webHost(t, &opened)
	for _, u := range []string{"https://a.org/1", "https://a.org/2", "https://b.org/"} {
		h.replies = append(h.replies, callsTool("web_fetch", obj{"url": u}))
	}
	h.replies = append(h.replies, says("done"))
	b := &settingsBrowser{choice: "session"}
	h.ask(obj{}, obj{"text": "hello", "mode": "ask"}, b.handle)
	if len(b.asked) != 2 || b.asked[0]["site"] != "a.org" || b.asked[1]["site"] != "b.org" || len(opened) != 3 {
		t.Errorf("asked %v, opened %v", b.asked, opened)
	}
}

func TestAgentsWebResults(t *testing.T) {
	opened := []string{}
	h := webHost(t, &opened)
	h.replies = append(h.replies,
		callsTool("web_fetch", obj{"url": "https://x.org/long"}),
		callsTool("web_fetch", obj{"url": "https://x.org/long", "offset": 16000}),
		callsTool("web_fetch", obj{"url": "https://x.org/long", "offset": 99999}),
		callsTool("web_fetch", obj{"url": "https://x.org/missing"}),
		callsTool("web_fetch", obj{"url": "https://x.org/pdf"}),
		callsTool("web_fetch", obj{"url": "https://x.org/down"}), says("done"))
	msgs := h.ask(obj{"private": true}, obj{"text": "x.org", "mode": "ask"}, nil)
	for i, want := range [][]string{
		{"[https://x.org/long]", "Title: A page", "go on with offset 16000"},
		{"[https://x.org/long]", "123456789\n", "characters 16000 to 32000 of 40000"},
		{"has only 40000"},
		{"status 404", "Not found"},
		{"application/pdf, 1234 bytes", "curl -o"},
		{"connection refused"},
	} {
		text := toolText(t, msgs, i)
		for _, w := range want {
			if !strings.Contains(text, w) {
				t.Errorf("answer %d lacks %q: %.200q", i, w, text)
			}
		}
		ok := ofType(msgs, "tool-end")[i]["message"].(obj)["ok"]
		if ok != (i < 2) {
			t.Errorf("answer %d has ok %v", i, ok)
		}
	}
	// reading on does not load the page again
	if len(opened) != 4 {
		t.Errorf("opened %v", opened)
	}
}
