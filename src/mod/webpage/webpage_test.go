package webpage

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func convert(t *testing.T, source string) *Document {
	t.Helper()
	base, _ := url.Parse("https://example.com/docs/page.html")
	doc, err := Convert(source, base)
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestConvertBlocks(t *testing.T) {
	cases := []struct{ name, source, want string }{
		{"paragraphs", "<p>One\n two</p><p>Three<br>four</p>loose <b>text</b>", "One two\n\nThree\nfour\n\nloose text"},
		{"headings", "<h1>Big <i>one</i></h1><h3>Small</h3>", "# Big one\n\n### Small"},
		{"links", `<p>See <a href="../a b.html">this</a>, <a href="https://x.org/?q=(1)">that</a>.</p>`, "See [this](https://example.com/a%20b.html), [that](https://x.org/?q=%281%29)."},
		{"links without a target", `<p><a href="#top">Up</a> <a href="javascript:alert(1)">Run</a> <a href="page.html#x">Here</a> <a href="data:text/html,x">Data</a></p>`, "Up Run Here Data"},
		{"card link", `<a href="/c"><div><h2>Title</h2><p>Text</p></div></a>`, "[Title Text](https://example.com/c)"},
		{"list", "<ul><li>One</li><li>Two<ul><li>Inner</li></ul></li></ul>", "- One\n- Two\n  - Inner"},
		{"numbered list", `<ol start="3"><li><p>Three</p></li><li>Four</li></ol>`, "3. Three\n4. Four"},
		{"quote", "<blockquote><p>a</p><p>b</p></blockquote>", "> a\n> b"},
		{"code", "<p>Run <code>ls -l</code></p><pre><code class=\"language-go\">if x {\n\ty()\n}\n</code></pre>", "Run `ls -l`\n\n```go\nif x {\n\ty()\n}\n```"},
		{"code with a fence", "<pre>```\nx</pre>", "````\n```\nx\n````"},
		{"table", "<table><caption>Prices</caption><tr><th>Item</th><th>Cost</th></tr><tr><td>A|B</td><td><p>2</p></td></tr></table>", "Prices\n\n| Item | Cost |\n| --- | --- |\n| A\\|B | 2 |"},
		{"table for layout", "<table><tr><td><h2>Left</h2></td><td><p>Right</p></td></tr></table>", "## Left\n\nRight"},
		{"image", `<p><img src="a.png" alt="A cat"><img src="b.png"></p>`, "[image: A cat]"},
		{"hidden", `<p>Seen</p><p hidden>a</p><p style="color:red; display : none">b</p><span aria-hidden="true">c</span><script>d</script><!-- e --><noscript>f</noscript>`, "Seen"},
		{"invisible characters", "<p>a\u200bb\u202ec\U000e0041d&shy;e</p>", "abcde"},
		{"block in inline", "<span>a<div>b</div>c</span>", "a\n\nb\n\nc"},
		{"neighbours", `<p><a href="/a">A</a><a href="/b">B</a><img src=x alt=C></p>`, "[A](https://example.com/a) [B](https://example.com/b) [image: C]"},
		{"form pages", "<form><p>Text</p><input value=x><button>Go</button></form>", "Text"},
	}
	for _, c := range cases {
		if got := convert(t, "<html><body>"+c.source).Text; got != c.want {
			t.Errorf("%s:\n got %q\nwant %q", c.name, got, c.want)
		}
	}
}

func TestConvertFindsTheContent(t *testing.T) {
	long := strings.Repeat("Real words of the page. ", 20)
	frame := func(middle string) string {
		return `<html><head><title> A
			title </title><meta name="description" content="About it"></head><body><header><a href="/">Site</a></header><nav>Menu</nav>` + middle + `<aside>Ads</aside><footer>Imprint</footer></body></html>`
	}
	for name, middle := range map[string]string{
		"main":          "<div>Cookies</div><main><header><h1>Head</h1></header>" + long + "<nav>Inner</nav></main>",
		"role":          `<div>Cookies</div><div role="main"><h1>Head</h1>` + long + "</div>",
		"one article":   "<div>Cookies</div><article><header><h1>Head</h1></header>" + long + "</article>",
		"only a body":   "<h1>Head</h1><p>" + long + "</p>",
		"an empty main": "<main></main><h1>Head</h1><p>" + long + "</p>",
	} {
		doc := convert(t, frame(middle))
		if doc.Title != "A title" || doc.Description != "About it" {
			t.Errorf("%s: title %q, description %q", name, doc.Title, doc.Description)
		}
		if want := "# Head\n\n" + strings.TrimSpace(long); doc.Text != want {
			t.Errorf("%s: got %q", name, doc.Text)
		}
	}
	furniture := `<h1>Head<span class="mw-editsection">[<a href="/e">edit</a>]</span></h1><ul>` + strings.Repeat(`<li><a href="/de" hreflang="de">Deutsch</a></li>`, 6) + "</ul><p>" + long + "</p>"
	if got, want := convert(t, frame(furniture)).Text, "# Head\n\n"+strings.TrimSpace(long); got != want {
		t.Errorf("edit links and languages stay: %q", got)
	}
	// a page with nothing else shows its menu
	if got := convert(t, frame("")).Text; !strings.Contains(got, "Menu") || !strings.Contains(got, "Imprint") {
		t.Errorf("a page of menus gave %q", got)
	}
	if got := convert(t, `<head><base href="https://other.org/x/"></head><p><a href="y">z</a></p>`).Text; got != "[z](https://other.org/x/y)" {
		t.Errorf("base is ignored: %q", got)
	}
}

// Pages made to be expensive have to end quickly, with or without an error
func TestConvertHostilePages(t *testing.T) {
	text := strings.Repeat("some `words` here\n", 40000)
	for name, source := range map[string]string{
		"lists":  strings.Repeat("<ul><li>", 200) + strings.ReplaceAll(text, "\n", "<br>"),
		"quotes": strings.Repeat("<blockquote>", 400) + strings.ReplaceAll(text, "\n", "<br>"),
		"code":   strings.Repeat("<code><span>", 200) + text,
		"links":  strings.Repeat(`<a href="x"><table><tr><td>`, 90) + text,
		"tables": strings.Repeat("<table><tr><td>a<td>", 120) + text,
		"depth":  strings.Repeat("<div>", 100000) + text,
		"tags":   strings.Repeat("<p><b><i>", 100000),
	} {
		began := time.Now()
		Convert(source, nil)
		d := time.Since(began)
		if d > 10*time.Second {
			t.Errorf("%s took %v", name, d)
		}
	}
}

func FuzzConvert(f *testing.F) {
	f.Add("<ul><li><table><tr><td><a href=x>y</a>")
	f.Add("<pre>```<code class=language-x>")
	base, _ := url.Parse("https://example.com/")
	f.Fuzz(func(t *testing.T, source string) { Convert(source, base) })
}

func TestRead(t *testing.T) {
	mux := http.NewServeMux()
	reply := func(path, contentType, body string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if contentType == "none" {
				w.Header()["Content-Type"] = nil
			} else {
				w.Header().Set("Content-Type", contentType)
			}
			if path == "/missing" {
				w.WriteHeader(http.StatusNotFound)
			}
			w.Write([]byte(body))
		})
	}
	ascii := strings.Repeat("a", 3000)
	reply("/html", "text/html; charset=utf-8", "<title>T</title><p>Hé</p>")
	reply("/big5", "text/html; charset=big5", "<p>\xa4\xa4\xa4\xe5</p>")
	reply("/meta", "text/html", "<meta charset=\"shift_jis\"><p>\x93\xfa\x96\x7b</p>")
	reply("/late", "text/plain", ascii+"é中")
	reply("/latin", "text/plain", "caf\xe9")
	reply("/json", "application/json", `{"a":1}`)
	reply("/none", "none", "<!DOCTYPE html><p>Found out</p>")
	reply("/png", "image/png", "\x89PNG\r\n\x1a\n\x00\x00")
	reply("/fake", "text/plain", "MZ\x00\x01")
	reply("/missing", "text/html", "<p>Not here</p>")
	mux.HandleFunc("/moved", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/html", http.StatusFound) })
	srv := httptest.NewServer(mux)
	defer srv.Close()

	cases := []struct {
		path, format, text string
		status             int
	}{
		{"/html", FormatMarkdown, "Hé", 200},
		{"/moved", FormatMarkdown, "Hé", 200},
		{"/big5", FormatMarkdown, "中文", 200},
		{"/meta", FormatMarkdown, "日本", 200},
		{"/late", FormatText, ascii + "é中", 200},
		{"/latin", FormatText, "café", 200},
		{"/json", FormatText, `{"a":1}`, 200},
		{"/none", FormatMarkdown, "Found out", 200},
		{"/png", FormatBinary, "", 200},
		{"/fake", FormatBinary, "", 200},
		{"/missing", FormatMarkdown, "Not here", 404},
	}
	for _, c := range cases {
		p, err := Read(context.Background(), srv.Client(), srv.URL+c.path, Options{})
		if err != nil {
			t.Errorf("%s: %v", c.path, err)
			continue
		}
		if p.Format != c.format || p.Text != c.text || p.Status != c.status || p.Ok != (c.status == 200) {
			t.Errorf("%s: got %+v", c.path, p)
		}
		if c.path == "/moved" && p.URL != srv.URL+"/html" {
			t.Errorf("the address after the redirect is %q", p.URL)
		}
	}

	p, err := Read(context.Background(), srv.Client(), srv.URL+"/late", Options{MaxBytes: 1000})
	if err != nil || !p.Truncated || len(p.Text) != 1000 {
		t.Errorf("a long page was not cut: %v, %d", err, len(p.Text))
	}
	for _, bad := range []string{"", "example.com", "ftp://example.com/", "file:///etc/hosts", "http://", "http://%zz/"} {
		if _, err := Read(context.Background(), srv.Client(), bad, Options{}); err == nil {
			t.Errorf("%q was read", bad)
		}
	}
}
