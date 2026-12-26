package agi

import (
	"net/url"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/webpage"
)

// The tool web_search of the Agents app (web/Agents/backend/lib/search.js)

// The parts of DuckDuckGo's page that matter: an advertisement, results with
// their real address in a parameter, a link that is no result
const searchPage = `<!DOCTYPE html><html><body><div id="links">
<div class="result results_links result--ad"><h2><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=shop.example&amp;u3=x">Buy &amp; save</a></h2>
<a class="result__snippet" href="https://duckduckgo.com/y.js?x">An advertisement</a></div>
<div class="result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.example%2Fdoc%2Fdevel%2Frelease%3Fa%3D1%26b%3D2&amp;rut=abc">Go &#39;Release&#39; <b>History</b></a></h2>
<a class="result__url" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.example%2F">go.example</a>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">The <b>latest</b> Go
 release &#x4E2D;&#25991;</a></div>
<div class="result"><h2><a class='result__a' href='https://plain.example/page'>Plain link</a></h2></div>
<div class="nav-link"><a href="/feedback">Feedback</a></div>
</div></body></html>`

func TestAgentsWebSearch(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("web_search", obj{"query": "go release", "recent": "month"}),
		callsTool("web_fetch", obj{"url": "https://go.example/doc/devel/release?a=1&b=2"}),
		callsTool("web_fetch", obj{"url": "https://go.example/other?data=secret"}),
		says("Found."))
	asked := []obj{}
	h.fetch = func(o obj) (obj, error) {
		asked = append(asked, o)
		return obj{"ok": true, "status": 200, "body": searchPage}, nil
	}
	h.readPage = func(address string, local bool) (*webpage.Page, error) {
		return &webpage.Page{URL: address, Ok: true, Status: 200, Text: "text of " + address}, nil
	}
	b := settingsBrowser{choice: "deny"}
	msgs := h.ask(obj{}, obj{"text": "What is new in Go?", "mode": "ask"}, b.handle)
	lastTurn(t, msgs, "done")

	want := "1. Go 'Release' History\n   https://go.example/doc/devel/release?a=1&b=2\n   The latest Go release \u4e2d\u6587\n2. Plain link\n   https://plain.example/page"
	if got := toolText(t, msgs, 0); got != want {
		t.Errorf("results:\n%s", got)
	}
	u, err := url.Parse(asked[0]["url"].(string))
	if err != nil || len(asked) != 1 || u.Host != "html.duckduckgo.com" || u.Query().Get("q") != "go release" || u.Query().Get("df") != "m" {
		t.Errorf("asked: %v %v", asked, err)
	}
	// the page that was found needs no question, another address of the site does
	if got := toolText(t, msgs, 1); !strings.Contains(got, "text of https://go.example/doc") {
		t.Errorf("the result was not read: %s", got)
	}
	if n := len(ofType(msgs, "approval")); n != 1 || strings.Contains(toolText(t, msgs, 2), "text of") {
		t.Errorf("%d questions, the other address gave %q", n, toolText(t, msgs, 2))
	}
}

func TestAgentsWebSearchRefused(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("web_search", obj{"query": "teapot"}),
		callsTool("web_search", obj{"query": "something rare"}),
		callsTool("web_search", obj{"query": " "}),
		callsTool("web_search", obj{"query": "x", "recent": "decade"}),
		says("ok"))
	pages := 0
	h.fetch = func(o obj) (obj, error) {
		u, _ := url.Parse(o["url"].(string))
		if u.Host == "html.duckduckgo.com" {
			pages++
			return obj{"ok": true, "status": 202, "body": `<form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form>`}, nil
		}
		if u.Query().Get("q") != "teapot" {
			return obj{"ok": true, "status": 200, "body": `{"AbstractText":"","RelatedTopics":[]}`}, nil
		}
		return obj{"ok": true, "status": 200, "body": `{"Heading":"Teapot","AbstractText":"A vessel for tea.","AbstractURL":"https://wiki.example/Teapot",
			"RelatedTopics":[{"Name":"More","Topics":[{"Text":"Kettle - Boils water.","FirstURL":"https://duckduckgo.com/Kettle"}]}]}`}, nil
	}
	msgs := h.ask(obj{}, obj{"text": "Hi", "mode": "ask"}, nil)
	lastTurn(t, msgs, "done")
	if got := toolText(t, msgs, 0); !strings.Contains(got, "check that a person is searching") || !strings.Contains(got, "https://wiki.example/Teapot\n   A vessel for tea.") || !strings.Contains(got, "Kettle") {
		t.Errorf("what the API knows: %s", got)
	}
	if got := toolText(t, msgs, 1); !strings.HasPrefix(got, "Error: DuckDuckGo wants to check") {
		t.Errorf("nothing at all: %s", got)
	}
	if pages != 1 {
		t.Errorf("the page was asked %d times after it refused", pages)
	}
	for i, want := range map[int]string{2: "query is missing", 3: "recent has to be"} {
		if got := toolText(t, msgs, i); !strings.Contains(got, want) {
			t.Errorf("call %d: %s", i, got)
		}
	}
}

func TestAgentsWebSearchSwitchedOff(t *testing.T) {
	h := newAgentsHost(t, callsTool("web_search", obj{"query": "x"}), says("ok"))
	h.post("Agents/backend/api.agi", obj{"action": "save-settings", "settings": obj{"webSearch": false}})
	msgs := h.ask(obj{}, obj{"text": "Hi", "mode": "auto"}, nil)
	lastTurn(t, msgs, "done")
	if !strings.Contains(toolText(t, msgs, 0), "no tool named web_search") || strings.Contains(asJSON(h.requests[0]), `"web_search"`) {
		t.Errorf("web_search is still there: %s", toolText(t, msgs, 0))
	}
	if system := h.requests[0]["messages"].([]interface{})[0].(obj)["content"].(string); !strings.Contains(system, "There is no web search") {
		t.Errorf("the instructions do not say so")
	}
}
