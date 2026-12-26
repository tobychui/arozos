package agi

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The settings tools of the Agents app (web/Agents/backend/lib/settings.js):
// what the model asks for, what the user is asked, and which requests the
// browser gets to make.

// settingsBrowser answers the requests of the settings tools from a map of
// "METHOD path" and keeps what was asked. choice answers permission questions.
type settingsBrowser struct {
	answers map[string]string
	choice  string
	asked   []obj // approval messages
	made    []obj // requests
}

func (b *settingsBrowser) handle(msg obj) []obj {
	switch msg["type"] {
	case "approval":
		b.asked = append(b.asked, msg)
		return []obj{{"type": "approve", "id": msg["id"], "choice": b.choice}}
	case "setting":
		r := msg["request"].(obj)
		b.made = append(b.made, r)
		method, _ := r["method"].(string)
		if method == "" {
			method = "GET"
		}
		path, _ := r["path"].(string)
		if local, ok := r["local"].(string); ok {
			method, path = "LOCAL", local
		}
		text, ok := b.answers[method+" "+path]
		if !ok {
			text = `"OK"`
		}
		return []obj{{"type": "setting-result", "id": msg["id"], "result": obj{"text": text}}}
	}
	return nil
}

// paths lists the requests that change something as "path form"
func (b *settingsBrowser) paths() string {
	out := []string{}
	for _, r := range b.made {
		if form, ok := r["form"].(obj); ok && len(form) > 0 {
			out = append(out, r["path"].(string)+" "+asJSON(form))
		}
	}
	return strings.Join(out, "\n")
}

func settingsCall(tool string, action string, args obj) func(h *agentsHost) {
	return func(h *agentsHost) {
		h.replies = append(h.replies, callsTool(tool, obj{"action": action, "args": args}), says("done"))
	}
}

func (h *agentsHost) settings(b *settingsBrowser, mode string, call func(h *agentsHost)) (string, []obj) {
	h.t.Helper()
	call(h)
	msgs := h.ask(obj{}, obj{"text": "please", "mode": mode}, b.handle)
	lastTurn(h.t, msgs, "done")
	return toolText(h.t, msgs, 0), msgs
}

func TestAgentsSettingsReadAndDocs(t *testing.T) {
	h := newAgentsHost(t)
	b := &settingsBrowser{answers: map[string]string{
		"GET system/users/userinfo": `{"Username":"alice","Icondata":"data:image/png;base64,AAAA","Usergroup":["default"]}`,
		"GET system/setting/list":   `[{"Group":"Users","Modules":[{"Name":"My Account","Group":"Users"}]}]`,
	}}
	text, _ := h.settings(b, "ask", settingsCall("settings_read", "account.info", nil))
	if !strings.Contains(text, "alice") || strings.Contains(text, "base64") || len(b.asked) != 0 {
		t.Errorf("account.info gave %q after %d questions", text, len(b.asked))
	}

	text, _ = h.settings(b, "ask", func(h *agentsHost) { h.replies = append(h.replies, callsTool("settings_docs", obj{}), says("done")) })
	if !strings.Contains(text, "desktop.set_theme*") || !strings.Contains(text, "My Account") || strings.Contains(text, "users.create") {
		t.Errorf("the overview of a normal user is %q", text)
	}
	h.admin = true
	text, _ = h.settings(b, "ask", func(h *agentsHost) {
		h.replies = append(h.replies, callsTool("settings_docs", obj{"area": "users"}), says("done"))
	})
	if !strings.Contains(text, "users.create [change]") || !strings.Contains(text, "username: ") || !strings.Contains(text, "storage.disks") || strings.Contains(text, "- desktop.get") {
		t.Errorf("the users area of an administrator is %q", text)
	}

	text, msgs := h.settings(b, "ask", func(h *agentsHost) {
		h.replies = append(h.replies, callsTool("settings_open", obj{"page": "my account"}), says("done"))
	})
	end := ofType(msgs, "tool-end")[0]["message"].(obj)
	if extra, _ := end["extra"].(obj); extra == nil || asJSON(extra["page"]) != `{"group":"Users","name":"My Account"}` {
		t.Errorf("settings_open gave %q %v", text, end["extra"])
	}
}

func TestAgentsSettingsPermission(t *testing.T) {
	theme := settingsCall("settings_change", "desktop.set_theme", obj{"theme": "dark"})
	create := settingsCall("settings_change", "users.create", obj{"username": "bob", "group": "default"})
	cases := []struct {
		name      string
		mode      string
		admin     bool
		choice    string
		call      func(h *agentsHost)
		questions int
		requests  int
	}{
		{"own setting, allowed", "ask", false, "once", theme, 1, 1},
		{"own setting, refused", "ask", false, "deny", theme, 1, 0},
		{"own setting, auto run", "auto", false, "", theme, 0, 1},
		{"server setting, auto run", "auto", true, "once", create, 1, 1},
		{"server setting, auto run, refused", "auto", true, "deny", create, 1, 0},
		{"server setting, not an administrator", "auto", false, "once", create, 0, 0},
		{"public page, auto run", "auto", false, "deny", settingsCall("settings_change", "network.set_homepage", obj{"enabled": true}), 1, 0},
		{"change through settings_read", "auto", true, "once", settingsCall("settings_read", "users.create", obj{"username": "bob", "group": "default"}), 0, 0},
		{"missing argument", "auto", true, "once", settingsCall("settings_change", "users.create", obj{"username": "bob"}), 0, 0},
		{"unknown argument", "ask", true, "once", settingsCall("settings_change", "users.remove", obj{"username": "bob", "note": "x"}), 0, 0},
		{"unknown action", "auto", true, "once", settingsCall("settings_change", "constructor", obj{}), 0, 0},
		{"bad value", "ask", false, "once", settingsCall("settings_change", "desktop.set_theme", obj{"theme": "blue"}), 0, 0},
	}
	for _, c := range cases {
		h := newAgentsHost(t)
		h.admin = c.admin
		b := &settingsBrowser{choice: c.choice}
		text, _ := h.settings(b, c.mode, c.call)
		if len(b.asked) != c.questions || len(b.made) != c.requests {
			t.Errorf("%s: %d questions and %d requests, want %d and %d (%s)", c.name, len(b.asked), len(b.made), c.questions, c.requests, text)
		}
	}
}

// "Allow here" covers the user's own settings only
func TestAgentsSettingsSessionPermission(t *testing.T) {
	h := newAgentsHost(t)
	h.admin = true
	h.replies = append(h.replies,
		callsTool("settings_change", obj{"action": "desktop.set_theme", "args": obj{"theme": "dark"}}),
		callsTool("settings_change", obj{"action": "desktop.set_theme", "args": obj{"theme": "light"}}),
		callsTool("settings_change", obj{"action": "users.remove", "args": obj{"username": "bob"}}),
		callsTool("settings_change", obj{"action": "users.remove", "args": obj{"username": "eve"}}), says("done"))
	b := &settingsBrowser{choice: "session"}
	h.ask(obj{}, obj{"text": "please", "mode": "ask"}, b.handle)
	if len(b.asked) != 3 {
		t.Fatalf("%d questions, want 3", len(b.asked))
	}
	if b.asked[0]["always"] != false || b.asked[1]["always"] != true {
		t.Errorf("the questions are marked %v and %v", b.asked[0]["always"], b.asked[1]["always"])
	}
}

func TestAgentsSettingsPasswordsStayInTheBrowser(t *testing.T) {
	h := newAgentsHost(t)
	h.admin = true
	b := &settingsBrowser{choice: "once"}
	h.settings(b, "ask", settingsCall("settings_change", "users.create", obj{"username": "bob", "group": "default"}))
	if b.made[0]["newPassword"] != "password" || strings.Contains(b.paths(), "password") {
		t.Errorf("the request to create an account is %v", b.made[0])
	}
	b.made = nil
	h.settings(b, "ask", settingsCall("settings_change", "users.reset_password", obj{"username": "bob"}))
	if b.made[0]["secret"] != true {
		t.Errorf("the new password is not kept from the model: %v", b.made[0])
	}
}

// Changes of one part must not lose the others, since the server wants all
func TestAgentsSettingsKeepWhatIsNotChanged(t *testing.T) {
	answers := map[string]string{
		"POST system/users/editUser":       `{"Username":"bob","Icondata":"","Usergroup":["default","media"],"Quota":-1}`,
		"POST system/permission/editgroup": `{"Name":"media","IsAdmin":false,"DefaultInterfaceModule":"Drive","DefaultStorageQuota":1073741824,"AccessibleModules":["Photo","Movie"]}`,
		"GET system/permission/listgroup":  `["administrator","media"]`,
		"GET system/storage/drives":        `{"groups":[],"drives":[{"uuid":"s1","rule":{"other":"denied","groups":{"default":"readonly"}}}]}`,
		"GET system/aimodel/config":        `{"endpoint":"http://ai/v1","defaultModel":"a","apiFormat":"openai","currency":"EUR","hasKey":true,"keyHint":"sk-1"}`,
		"POST system/bootflags":            `{"Hostname":"box","MaxUploadSize":100,"EnableGzip":true,"FromStartFlag":[]}`,
	}
	cases := []struct {
		action string
		args   obj
		want   []string
	}{
		{"users.set_quota", obj{"username": "bob", "quota": 2}, []string{`"newgroup":"[\"default\",\"media\"]"`, `"quota":2147483648`}},
		{"users.set_groups", obj{"username": "bob", "groups": []string{"media"}}, []string{`"newgroup":"[\"media\"]"`, `"quota":-1`}},
		{"groups.edit", obj{"group": "media", "add_apps": "Music", "remove_apps": "movie"}, []string{`"permission":"[\"Photo\",\"Music\"]"`, `"interfaceModule":"Drive"`, `"defaultQuota":1073741824`, `"isAdmin":"false"`}},
		{"storage.set_access", obj{"drive": "s1:/", "group": "media", "level": "write"}, []string{`\"default\":\"readonly\"`, `\"media\":\"readwrite\"`, `\"other\":\"denied\"`}},
		{"ai.set_default_model", obj{"model": "b"}, []string{`"endpoint":"http://ai/v1"`, `"defaultModel":"b"`, `"currency":"EUR"`}},
		{"system.set_runtime", obj{"setting": "EnableGzip", "value": "false"}, []string{`"value":"{\"EnableGzip\":false}"`}},
		{"system.set_runtime", obj{"setting": "MaxUploadSize", "value": "200"}, []string{`"value":"{\"MaxUploadSize\":200}"`}},
	}
	for _, c := range cases {
		h := newAgentsHost(t)
		h.admin = true
		b := &settingsBrowser{answers: answers, choice: "once"}
		text, _ := h.settings(b, "ask", settingsCall("settings_change", c.action, c.args))
		for _, w := range c.want {
			if !strings.Contains(b.paths(), w) {
				t.Errorf("%s: %s is missing from\n%s\n(%s)", c.action, w, b.paths(), text)
			}
		}
	}
}

func TestAgentsSettingsErrorsReachTheModel(t *testing.T) {
	h := newAgentsHost(t)
	b := &settingsBrowser{choice: "once", answers: map[string]string{"POST system/register/email": `{"error":"Invalid or malformed email"}`}}
	text, msgs := h.settings(b, "ask", settingsCall("settings_change", "account.set_email", obj{"email": "x"}))
	if !strings.Contains(text, "malformed") || ofType(msgs, "tool-end")[0]["message"].(obj)["ok"] != false {
		t.Errorf("the refusal became %q", text)
	}
}

func TestAgentsSettingsInPrivateChats(t *testing.T) {
	h := newAgentsHost(t)
	h.replies = append(h.replies, callsTool("settings_change", obj{"action": "desktop.set_theme", "args": obj{"theme": "dark"}}),
		callsTool("settings_read", obj{"action": "account.info"}), says("done"))
	b := &settingsBrowser{choice: "once", answers: map[string]string{"GET system/users/userinfo": `{"Username":"alice"}`}}
	msgs := h.ask(obj{"private": true}, obj{"text": "please", "mode": "auto"}, b.handle)
	if text := toolText(t, msgs, 0); !strings.Contains(text, "no tool") || !strings.Contains(toolText(t, msgs, 1), "alice") || len(b.made) != 1 {
		t.Errorf("a private chat got %q and made %d requests", text, len(b.made))
	}
}

// Every address the actions use has to be one the server registers
func TestAgentsSettingsAddressesExist(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "web", "Agents", "backend", "lib", "settings.js"))
	if err != nil {
		t.Fatal(err)
	}
	var server strings.Builder
	filepath.Walk(filepath.Join("..", ".."), func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() && (info.Name() == "web" || info.Name() == "files" || info.Name() == "third_party" || info.Name() == "system") {
			return filepath.SkipDir
		}
		if strings.HasSuffix(p, ".go") && !strings.HasSuffix(p, "_test.go") {
			b, _ := os.ReadFile(p)
			server.Write(b)
		}
		return nil
	})
	found := regexp.MustCompile(`"(system/[^"]+)"`).FindAllStringSubmatch(string(source), -1)
	if len(found) < 60 {
		t.Fatalf("only %d addresses found", len(found))
	}
	for _, m := range found {
		want := `"/` + m[1] + `"`
		if strings.HasSuffix(m[1], "/") {
			want = `"/` + m[1] // the rest is put together by the action
		}
		if !strings.Contains(server.String(), want) {
			t.Errorf("the server has no %s", m[1])
		}
	}
}
