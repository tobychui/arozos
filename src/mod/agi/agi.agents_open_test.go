package agi

import (
	"strings"
	"testing"
)

// desktop is a page that opens files: it knows an app for .mp3, asks the user
// about other types, and its browser blocks what has "blocked" in its name
func desktop(opened *[]string) func(msg obj) []obj {
	return func(msg obj) []obj {
		if msg["type"] != "open" {
			return nil
		}
		path := msg["path"].(string)
		*opened = append(*opened, path)
		result := obj{"app": "", "error": ""}
		switch {
		case strings.Contains(path, "blocked"):
			result["error"] = "blocked"
		case strings.Contains(path, "failed"):
			result["error"] = "failed"
		case strings.HasSuffix(path, "/"):
			result["app"] = "File Manager"
		case strings.HasSuffix(path, ".mp3"):
			result["app"] = "Musicify"
		}
		//an answer to something else must not be taken for this one
		return []obj{{"type": "open-result", "id": "other", "result": obj{"error": "wrong"}}, {"type": "open-result", "id": msg["id"], "result": result}}
	}
}

func TestAgentsOpenFile(t *testing.T) {
	calls := []struct {
		tool  string
		args  obj
		want  string
		ok    bool
		extra string // the path of the button
	}{
		{"open_file", obj{"path": "~/a b.mp3"}, "Opened user:/a b.mp3 in Musicify", true, "user:/a b.mp3"},
		{"open_file", obj{"path": "user:/sub"}, "Opened user:/sub/ in File Manager", true, "user:/sub/"},
		{"open_file", obj{"path": "user:/x.foo"}, "the user is asked which one opens user:/x.foo", true, "user:/x.foo"},
		{"open_file", obj{"path": "user:/blocked.mp3"}, "The user sees a button", false, "user:/blocked.mp3"},
		{"open_file", obj{"path": "user:/failed.mp3"}, "could not open", false, ""},
		{"open_file", obj{"path": "user:/none.mp3"}, "does not exist", false, ""},
		{"open_file", obj{}, "is missing", false, ""},
		{"bash", obj{"command": "cd sub && open ../*.mp3 ."}, "blocked.mp3: the browser blocked", false, ""},
	}
	h := newAgentsHost(t)
	for _, c := range calls {
		h.replies = append(h.replies, callsTool(c.tool, c.args))
	}
	h.replies = append(h.replies, says("ok"))
	for _, name := range []string{"a b.mp3", "x.foo", "blocked.mp3", "failed.mp3", "sub/x"} {
		h.write("user/"+name, "x")
	}
	opened := []string{}
	msgs := h.ask(obj{}, obj{"text": "Play it", "mode": "ask"}, desktop(&opened))
	lastTurn(t, msgs, "done")
	ends := ofType(msgs, "tool-end")
	for i, c := range calls {
		m := ends[i]["message"].(obj)
		if got := toolText(t, msgs, i); !strings.Contains(got, c.want) || m["ok"] != c.ok {
			t.Errorf("%v: %q (%v), want %q", c.args, got, m["ok"], c.want)
		}
		if c.tool == "bash" {
			continue
		}
		extra, _ := m["extra"].(obj)
		if path, _ := extra["open"].(string); path != c.extra {
			t.Errorf("%v: a button for %q, want %q", c.args, path, c.extra)
		}
	}
	if n := len(ofType(msgs, "approval")); n != 0 {
		t.Errorf("%d questions, but opening a file changes nothing", n)
	}
	want := "user:/a b.mp3 user:/sub/ user:/x.foo user:/blocked.mp3 user:/failed.mp3 user:/a b.mp3 user:/blocked.mp3 user:/failed.mp3 user:/sub/"
	if got := strings.Join(opened, " "); got != want {
		t.Errorf("opened %s\nwant   %s", got, want)
	}
}

// Stop while the page has not answered yet
func TestAgentsOpenFileStopped(t *testing.T) {
	for _, call := range []struct {
		tool string
		args obj
	}{{"open_file", obj{"path": "user:/a.mp3"}}, {"bash", obj{"command": "open a.mp3; echo > made"}}} {
		h := newAgentsHost(t, callsTool(call.tool, call.args))
		h.write("user/a.mp3", "x")
		msgs := h.ask(obj{}, obj{"text": "Play it", "mode": "auto"}, func(msg obj) []obj {
			if msg["type"] == "open" {
				return []obj{{"type": "stop"}}
			}
			return nil
		})
		lastTurn(t, msgs, "stopped")
		if h.read("user/made") != "" {
			t.Errorf("%s: the command line went on", call.tool)
		}
	}
}

// The terminal panel, where no turn is running
func TestAgentsOpenInTerminalPanel(t *testing.T) {
	h := newAgentsHost(t)
	h.write("user/a.mp3", "x")
	opened := []string{}
	page := desktop(&opened)
	msgs := h.talk(obj{}, func(msg obj) ([]obj, error) {
		switch msg["type"] {
		case "ready":
			return []obj{{"type": "shell", "line": "open a.mp3 && echo done"}}, nil
		case "shell-end":
			return nil, errHangUp
		}
		return page(msg), nil
	})
	if ends := ofType(msgs, "shell-end"); len(ends) != 1 || ends[0]["status"] != 0.0 || !strings.Contains(asJSON(ofType(msgs, "shell-output")), "done") {
		t.Errorf("messages: %v", msgs)
	}
	if len(opened) != 1 || opened[0] != "user:/a.mp3" {
		t.Errorf("opened %v", opened)
	}
}

// A private session cannot open what other sessions left behind
func TestAgentsPrivateSessionOpen(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("open_file", obj{"path": "user:/.appdata/Agents/memory/secret.md"}),
		callsTool("open_file", obj{"path": "user:/.appdata/Agents"}),
		callsTool("bash", obj{"command": "open user:/.appdata/Agents/memory/secret.md"}),
		callsTool("open_file", obj{"path": "user:/a.mp3"}),
		says("ok"))
	h.writeSecrets()
	h.write("user/a.mp3", "x")
	opened := []string{}
	msgs := h.ask(obj{"private": true}, obj{"text": "Hi", "mode": "auto"}, desktop(&opened))
	lastTurn(t, msgs, "done")
	if len(opened) != 1 || opened[0] != "user:/a.mp3" {
		t.Errorf("opened %v", opened)
	}
	if got := toolText(t, msgs, 0); !strings.Contains(got, "Permission denied") {
		t.Errorf("a memory: %q", got)
	}
}
