package agi

import (
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/robertkrimen/otto/parser"
)

// The skills that come with the Agents app (web/Agents/skills), and the tools
// skill_run and convert_document

// page is a browser that runs scripts and pretends to convert documents
func (h *agentsHost) page(choice string) func(msg obj) []obj {
	return func(msg obj) []obj {
		switch msg["type"] {
		case "approval":
			return []obj{{"type": "approve", "id": msg["id"], "choice": choice}}
		case "run":
			result := h.post("Agents/backend/run.agi", obj{"script": msg["script"], "args": msg["args"], "id": msg["id"]})
			return []obj{{"type": "run-result", "id": msg["id"], "result": result}}
		case "convert":
			r := msg["request"].(obj)
			result := obj{"notes": []string{"1 chart"}}
			if strings.Contains(r["path"].(string), "broken") {
				result = obj{"error": "Cannot open broken.docx"}
			} else {
				h.write(strings.Replace(r["output"].(string), ":", "", 1), "made by "+r["app"].(string))
			}
			return []obj{{"type": "convert-result", "id": msg["id"], "result": result}}
		}
		return nil
	}
}

func TestAgentsShippedSkillsAreComplete(t *testing.T) {
	h := newAgentsHost(t)
	folders, err := os.ReadDir(filepath.Join("..", "..", "web", "Agents", "skills"))
	if err != nil || len(folders) == 0 {
		t.Fatalf("no skills: %v", err)
	}
	list := h.post("Agents/backend/api.agi", obj{"action": "skills"})["skills"].([]interface{})
	if len(list) != len(folders) {
		t.Errorf("%d skills are listed, there are %d", len(list), len(folders))
	}
	for _, e := range list {
		s := e.(obj)
		id := s["id"].(string)
		description := s["description"].(string)
		// it is part of the instructions of every conversation
		if s["builtin"] != true || s["enabled"] != true || len(description) < 30 || len(description) > 180 {
			t.Errorf("%s: %v (%d characters)", id, s, len(description))
		}
		k := h.post("Agents/backend/api.agi", obj{"action": "skill", "id": id})["skill"].(obj)
		content := k["content"].(string)
		scripts := 0
		for _, f := range k["files"].([]interface{}) {
			file := f.(obj)
			name := file["name"].(string)
			if !strings.Contains(content, name) {
				t.Errorf("%s: the instructions do not mention %s", id, name)
			}
			if strings.HasSuffix(name, ".agi") {
				scripts++
				if _, err := parser.ParseFile(nil, name, file["content"].(string), 0); err != nil {
					t.Errorf("%s/%s: %v", id, name, err)
				}
			}
		}
		if (scripts > 0) != (s["scripts"] == true) {
			t.Errorf("%s: scripts is %v with %d scripts", id, s["scripts"], scripts)
		}
	}

	// without the Terminal no scripts run, so skills that need them are left out
	h.modules = []string{"Agents"}
	for _, e := range h.post("Agents/backend/api.agi", obj{"action": "skills"})["skills"].([]interface{}) {
		if e.(obj)["scripts"] == true {
			t.Errorf("%v is offered without the Terminal", e)
		}
	}
}

func TestAgentsOwnVersionOfAShippedSkill(t *testing.T) {
	h := newAgentsHost(t)
	api := func(body obj) obj { return h.post("Agents/backend/api.agi", body) }
	skill := func() obj { return api(obj{"action": "skill", "id": "shortcut-to-json"})["skill"].(obj) }
	if out := api(obj{"action": "delete-skill", "id": "shortcut-to-json"}); out["ok"] != false {
		t.Errorf("a skill of the app was deleted: %v", out)
	}
	if k := skill(); k["builtin"] != true || k["path"] != "" {
		t.Errorf("shipped: %v", k["path"])
	}
	// changing only the instructions keeps the script
	if out := api(obj{"action": "save-skill", "id": "shortcut-to-json", "name": "Mine", "description": "d", "content": "my steps"}); out["ok"] != true {
		t.Fatal(out)
	}
	k := skill()
	if k["builtin"] != false || k["replaces"] != true || k["content"] != "my steps\n" || len(k["files"].([]interface{})) != 1 {
		t.Errorf("own version: %v", k)
	}
	n := 0
	for _, e := range api(obj{"action": "skills"})["skills"].([]interface{}) {
		if e.(obj)["id"] == "shortcut-to-json" {
			n++
		}
	}
	if n != 1 {
		t.Errorf("the skill is listed %d times", n)
	}
	api(obj{"action": "delete-skill", "id": "shortcut-to-json"})
	if k := skill(); k["builtin"] != true {
		t.Errorf("the skill of the app did not come back")
	}
	api(obj{"action": "enable-skill", "id": "shortcut-to-json", "enabled": false})
	h.replies = append(h.replies, says("ok"))
	h.ask(obj{}, obj{"text": "Hi", "mode": "ask"}, nil)
	if system := asJSON(h.requests[0]); strings.Contains(system, "shortcut-to-json") || !strings.Contains(system, "convert-media") {
		t.Errorf("a skill that is off is still offered")
	}
}

func TestAgentsConvertDocument(t *testing.T) {
	calls := []struct {
		args obj
		want string
	}{
		{obj{"path": "~/a.docx", "output": "~/out/a.pdf"}, "Created user:/out/a.pdf\nLeft out: 1 chart"},
		{obj{"path": "user:/a.docx", "output": "user:/out/a.pdf"}, "exists already"},
		{obj{"path": "user:/a.docx", "output": "user:/out/a.pdf", "overwrite": true}, "Replaced user:/out/a.pdf"},
		{obj{"path": "user:/deck.pptx", "output": "user:/deck.md"}, "but not .md"},
		{obj{"path": "user:/a.docx", "output": "user:/a"}, "but not .?"},
		{obj{"path": "user:/a.exe", "output": "user:/a.pdf"}, ".exe is not a document"},
		{obj{"path": "user:/none.docx", "output": "user:/none.pdf"}, "does not exist"},
		{obj{"path": "user:/broken.docx", "output": "user:/broken.pdf"}, "Cannot open broken.docx"},
	}
	h := newAgentsHost(t)
	for _, c := range calls {
		h.replies = append(h.replies, callsTool("convert_document", c.args))
	}
	h.replies = append(h.replies, says("ok"))
	for _, name := range []string{"a.docx", "broken.docx", "deck.pptx", "a.exe"} {
		h.write("user/"+name, "x")
	}
	msgs := h.ask(obj{}, obj{"text": "Convert", "mode": "ask"}, h.page("once"))
	lastTurn(t, msgs, "done")
	for i, c := range calls {
		if got := toolText(t, msgs, i); !strings.Contains(got, c.want) {
			t.Errorf("%v: %q, want %q", c.args, got, c.want)
		}
	}
	if n := len(ofType(msgs, "approval")); n != 3 {
		t.Errorf("%d questions, want one for each call that can work", n)
	}
	if got := h.read("user/out/a.pdf"); got != "made by docs" {
		t.Errorf("file: %q", got)
	}
}

func TestAgentsSkillRun(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("skill_run", obj{"name": "tidy-folder", "args": obj{"folder": "~/"}}),
		callsTool("skill_run", obj{"name": "tidy-folder", "args": `{"folder": "user:/", "minSize": 100}`}),
		callsTool("skill_run", obj{"name": "tidy-folder", "file": "other.agi", "args": obj{}}),
		callsTool("skill_run", obj{"name": "convert-documents", "args": obj{}}),
		callsTool("skill_run", obj{"name": "nothing", "args": obj{}}),
		callsTool("skill_run", obj{"name": "tidy-folder"}),
		says("ok"))
	h.write("user/one.txt", "same text")
	h.write("user/sub/two.txt", "same text")
	h.write("user/three.txt", "same size")
	msgs := h.ask(obj{}, obj{"text": "Tidy", "mode": "ask"}, h.page("once"))
	lastTurn(t, msgs, "done")
	if got := toolText(t, msgs, 0); !strings.Contains(got, "1 groups") || !strings.Contains(got, "one.txt") || !strings.Contains(got, "two.txt") || strings.Contains(got, "three.txt") {
		t.Errorf("duplicates: %s", got)
	}
	for i, want := range []string{"", "No files with the same content", "one of duplicates.agi", "has no scripts", "no skill named", "args has to be"} {
		if got := toolText(t, msgs, i); !strings.Contains(got, want) {
			t.Errorf("call %d: %q, want %q", i, got, want)
		}
	}
	if n := len(ofType(msgs, "approval")); n != 2 {
		t.Errorf("%d questions", n)
	}
}

// A private session may run the app's own scripts, but not on what it must
// not see, and no scripts of the user
func TestAgentsPrivateSessionSkills(t *testing.T) {
	folder := "user:/.appdata/Agents/memory"
	calls := []struct {
		tool string
		args obj
		want string
	}{
		{"skill_run", obj{"name": "tidy-folder", "args": obj{"folder": folder}}, "Permission denied"},
		{"skill_run", obj{"name": "tidy-folder", "args": obj{"folder": "user:/x/../.AppData/agents"}}, "Permission denied"},
		{"skill_run", obj{"name": "tidy-folder", "args": obj{"folder": "user:/"}}, "Permission denied"},
		{"skill_run", obj{"name": "convert-photos", "args": obj{"input": []string{"user:/a.png", "user:/.appdata/Agents/x.png"}}}, "no skill named"},
		{"skill_run", obj{"name": "mine", "args": obj{}}, "only runs scripts of the skills that come with the app"},
		{"skill_run", obj{"name": "tidy-folder", "args": obj{"folder": "user:/docs"}}, "No files with the same content"},
		{"convert_document", obj{"path": folder + "/secret.md", "output": "user:/s.pdf"}, "Permission denied"},
		{"convert_document", obj{"path": "user:/docs/a.md", "output": folder + "/a.pdf"}, "Permission denied"},
		{"convert_document", obj{"path": "user:/docs/a.md", "output": "user:/docs/a.pdf"}, "Created"},
	}
	h := newAgentsHost(t)
	for _, c := range calls {
		h.replies = append(h.replies, callsTool(c.tool, c.args))
	}
	h.replies = append(h.replies, says("ok"))
	h.writeSecrets()
	h.write("user/docs/a.md", "# a")
	h.write("user/.appdata/Agents/skills/mine/SKILL.md", "---\nname: mine\n---\nx")
	h.write("user/.appdata/Agents/skills/mine/x.agi", "sendResp('SECRET')")
	msgs := h.ask(obj{"private": true, "skills": []string{"tidy-folder", "mine"}}, obj{"text": "Hi", "mode": "auto"}, h.page("once"))
	lastTurn(t, msgs, "done")
	for i, c := range calls {
		if got := toolText(t, msgs, i); !strings.Contains(got, c.want) {
			t.Errorf("%v: %q, want %q", c.args, got, c.want)
		}
	}
	if strings.Contains(asJSON(h.requests), "SECRET") {
		t.Errorf("something of other sessions reached the model")
	}
}

// ── The scripts ──────────────────────────────────────────────────────────

func (h *agentsHost) skill(id string, file string, args obj) obj {
	h.t.Helper()
	src, err := os.ReadFile(filepath.Join("..", "..", "web", "Agents", "skills", id, file))
	if err != nil {
		h.t.Fatal(err)
	}
	return h.post("Agents/backend/run.agi", obj{"script": string(src), "args": args, "id": "abcdefgh12"})
}

// A property list as Apple writes it, made with Python's plistlib
const shortcutPlist = "YnBsaXN0MDDWAQIDBAUGBwoLHjU2VEljb25UTWFkZVRNYW55XxARV0ZXb3JrZmxvd0FjdGlvbnNfEBdXRldvcmtmbG93Q2xpZW50VmVyc2lvbl8QGVdGV29ya2Zsb3dJbXBvcnRRdWVzdGlvbnPRCAlURGF0YUQAAf7/M0HFyFgkAAAArxASDA0ODxAREhMUFRYXGBkaGxwdEAAQARACEAMQBBAFEAYQBxAIEAkQChALEAwQDRAOEA8QEBARoh8m0iAhIiNfEBpXRldvcmtmbG93QWN0aW9uSWRlbnRpZmllcl8QGldGV29ya2Zsb3dBY3Rpb25QYXJhbWV0ZXJzXxAbaXMud29ya2Zsb3cuYWN0aW9ucy5nZXR0ZXh00SQlXxAQV0ZUZXh0QWN0aW9uVGV4dGxPYFl9ACAAJgAgADwAdwBvAHIAbABkAD7SICEnKF8QIGlzLndvcmtmbG93LmFjdGlvbnMubm90aWZpY2F0aW9u1ikqKywtLi8wMTIzNFNCaWdVRGVsYXlUTG9uZ1JPblVTb3VuZFZWb2x1bWUS/0NR/xP//////////V8QFHh4eHh4eHh4eHh4eHh4eHh4eHh4CQgjP9AAAAAAAABYMjYwNS4wLjWgAAgAFQAaAB8AJAA4AFIAbgBxAHYAewCEAJkAmwCdAJ8AoQCjAKUApwCpAKsArQCvALEAswC1ALcAuQC7AL0AwADFAOIA/wEdASABMwFMAVEBdAGBAYUBiwGQAZMBmQGgAaUBrgHFAcYBxwHQAdkAAAAAAAACAQAAAAAAAAA3AAAAAAAAAAAAAAAAAAAB2g=="

const shortcutXML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
	<key>Icon</key><dict><key>Data</key><data>
	AAH+
	/w==
	</data></dict>
	<key>Made</key><date>2024-02-29T12:30:00Z</date>
	<!-- <key>no</key> -->
	<key>WFWorkflowActions</key><array><dict>
		<key>WFWorkflowActionIdentifier</key><string>is.workflow.actions.gettext</string>
		<key>WFWorkflowActionParameters</key><dict><key>WFTextActionText</key><string>&#x4F60;&#22909; &amp; &lt;world&gt;</string>
			<key>Volume</key><real>0.25</real><key>On</key><true/><key>Delay</key><integer>-3</integer><key>Empty</key><string/></dict>
	</dict></array>
	<key>WFWorkflowImportQuestions</key><array/>
</dict></plist>`

func TestAgentsSkillShortcutToJSON(t *testing.T) {
	h := newAgentsHost(t)
	plist, _ := base64.StdEncoding.DecodeString(shortcutPlist)
	h.write("user/binary.shortcut", string(plist))
	h.write("user/text.shortcut", shortcutXML)
	h.write("user/desk.shortcut", "url\r\nMy Page\r\nhttps://example.com/?a=b\r\nimg/x.png\r\nopenin=tab\r\n")
	h.write("user/signed.shortcut", "AEA1\x00\x00\x00\x00xxxxxxxx")
	h.write("user/other.shortcut", "just some words")
	h.write("user/cut.shortcut", string(plist[:300]))

	parsed := func(name string) obj {
		t.Helper()
		if r := h.skill("shortcut-to-json", "convert.agi", obj{"input": "user:/" + name + ".shortcut"}); r["error"] != false {
			t.Fatalf("%s: %v", name, r["errorMsg"])
		} else if name == "binary" && !strings.Contains(r["output"].(string), "2 actions:\n1. gettext\n2. notification") {
			t.Errorf("answer: %v", r["output"])
		}
		out := obj{}
		if err := json.Unmarshal([]byte(h.read("user/"+name+".json")), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	d := parsed("binary")
	numbers := []int{}
	for i := 0; i < 18; i++ {
		numbers = append(numbers, i)
	}
	want := asJSON(obj{
		"Icon": obj{"Data": obj{"$data": "AAH+/w=="}}, "Made": obj{"$date": "2024-02-29T12:30:00.000Z"}, "Many": numbers,
		"WFWorkflowClientVersion": "2605.0.5", "WFWorkflowImportQuestions": []int{},
		"WFWorkflowActions": []obj{
			{"WFWorkflowActionIdentifier": "is.workflow.actions.gettext", "WFWorkflowActionParameters": obj{"WFTextActionText": "\u4f60\u597d & <world>"}},
			{"WFWorkflowActionIdentifier": "is.workflow.actions.notification", "WFWorkflowActionParameters": obj{
				"Sound": false, "On": true, "Volume": 0.25, "Delay": -3, "Big": 4282601983, "Long": strings.Repeat("x", 20)}},
		},
	})
	if got := asJSON(d); got != want {
		t.Errorf("binary:\n%s\nwant\n%s", got, want)
	}
	if got := asJSON(parsed("text")); got != `{"Icon":{"Data":{"$data":"AAH+/w=="}},"Made":{"$date":"2024-02-29T12:30:00Z"},"WFWorkflowActions":[{"WFWorkflowActionIdentifier":"is.workflow.actions.gettext","WFWorkflowActionParameters":{"Delay":-3,"Empty":"","On":true,"Volume":0.25,"WFTextActionText":"`+"\u4f60\u597d"+` \u0026 \u003cworld\u003e"}}],"WFWorkflowImportQuestions":[]}` {
		t.Errorf("xml: %s", got)
	}
	if got := asJSON(parsed("desk")); got != `{"Icon":"img/x.png","Name":"My Page","Path":"https://example.com/?a=b","Type":"url","openin":"tab"}` {
		t.Errorf("desktop shortcut: %s", got)
	}
	for name, want := range map[string]string{"signed": "Copy iCloud Link", "other": "neither", "cut": "damaged", "binary": "exists already", "none": "does not exist"} {
		r := h.skill("shortcut-to-json", "convert.agi", obj{"input": "user:/" + name + ".shortcut"})
		if msg, _ := r["errorMsg"].(string); r["error"] != true || !strings.Contains(msg, want) {
			t.Errorf("%s: %v", name, r)
		}
	}

	// a damaged list is refused, whatever is wrong with it
	for i := 8; i < len(plist); i += 3 {
		bad := append([]byte{}, plist...)
		bad[i] ^= 0xff
		h.write("user/bad.shortcut", string(bad))
		r := h.skill("shortcut-to-json", "convert.agi", obj{"input": "user:/bad.shortcut", "overwrite": true})
		if msg, _ := r["errorMsg"].(string); r["error"] == true && !strings.Contains(msg, "damaged") && !strings.Contains(msg, "Invalid") {
			t.Fatalf("byte %d: %v", i, msg)
		}
	}

	const id = "0123456789abcdef0123456789abcdef"
	h.fetch = func(o obj) (obj, error) {
		switch o["url"] {
		case "https://www.icloud.com/shortcuts/api/records/" + id:
			return obj{"ok": true, "status": 200, "body": `{"fields":{"name":{"value":"My: Shortcut"},"shortcut":{"value":{"downloadURL":"https://cvws.icloud-content.com/B/x/${f}?o=1"}}}}`}, nil
		case "https://cvws.icloud-content.com/B/x/shortcut?o=1":
			return obj{"ok": o["responseType"] == "base64", "status": 200, "body": shortcutPlist}, nil
		}
		return obj{"ok": false, "status": 404, "body": "{}"}, nil
	}
	h.write("user/Desktop/x.txt", "")
	if r := h.skill("shortcut-to-json", "convert.agi", obj{"input": "https://www.icloud.com/shortcuts/" + id}); r["error"] != false || h.read("user/Desktop/My Shortcut.json") != h.read("user/binary.json") {
		t.Errorf("link: %v", r)
	}
	for _, link := range []string{"https://www.icloud.com/shortcuts/ffffffffffffffffffffffffffffffff", "https://evil.example/shortcuts/" + id} {
		if r := h.skill("shortcut-to-json", "convert.agi", obj{"input": link}); r["error"] != true {
			t.Errorf("%s: %v", link, r)
		}
	}
}

func TestAgentsSkillConvertPhotos(t *testing.T) {
	h := newAgentsHost(t)
	picture := func(name string) {
		h.write("user/"+name, "")
		f, err := os.Create(h.path("user/" + name))
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		png.Encode(f, image.NewRGBA(image.Rect(0, 0, 200, 100)))
	}
	picture("p/a.png")
	picture("p/b.png")
	h.write("user/p/notes.txt", "x")
	h.write("user/p/bad.png", "x")
	r := h.skill("convert-photos", "convert.agi", obj{"input": "user:/p", "output": "user:/small", "maxSide": 50})
	out, _ := r["output"].(string)
	if r["error"] != false || !strings.Contains(out, "Written 2") || !strings.Contains(out, "user:/small/a.jpg (50 x 25)") || !strings.Contains(out, "Failed 1") {
		t.Fatalf("folder: %v", r)
	}
	if !strings.HasPrefix(h.read("user/small/a.jpg"), "\xff\xd8") {
		t.Errorf("a.jpg is no JPEG")
	}
	if r := h.skill("convert-photos", "convert.agi", obj{"input": []string{"user:/p/a.png"}, "output": "user:/small"}); !strings.Contains(r["output"].(string), "exists already") {
		t.Errorf("replaced a picture: %v", r)
	}
	// the original is never written over
	h.skill("convert-photos", "convert.agi", obj{"input": "user:/p/a.png", "format": "png", "maxSide": 20, "overwrite": true})
	if h.read("user/p/a (converted).png") == "" || h.read("user/p/a.png") != h.read("user/p/b.png") {
		t.Errorf("the original was changed")
	}
	for _, args := range []obj{{}, {"input": "user:/none.png"}, {"input": "user:/p/a.png", "format": "bmp"}, {"input": "user:/p/a.png", "maxSide": -4}, {"input": "user:/p", "output": "user:/x.jpg"}} {
		if r := h.skill("convert-photos", "convert.agi", args); r["error"] != true {
			t.Errorf("%v: %v", args, r)
		}
	}
}

func TestAgentsSkillConvertMedia(t *testing.T) {
	h := newAgentsHost(t)
	h.write("user/a.mov", "x")
	h.write("user/b.mp4", "x")
	for _, c := range []struct {
		args obj
		want string
	}{
		{obj{}, "needed"},
		{obj{"input": "user:/none.mov", "output": "user:/x.mp4"}, "does not exist"},
		{obj{"input": "user:/a.mov", "output": "user:/x.exe"}, "cannot write .exe"},
		{obj{"input": "user:/a.mov", "output": "user:/b.mp4"}, "exists already"},
		{obj{"input": "user:/a.mov", "output": "user:/x.mp4", "height": 700}, "one of 144"},
		{obj{"input": "user:/a.mov", "output": "user:/x.mp4", "shrink": 200}, "between 1 and 100"},
		// requirelib answers false when the server has no ffmpeg, as it does in this test
		{obj{"input": "user:/a.mov", "output": "user:/x.mp4"}, "ffmpeg is not installed"},
	} {
		if msg, _ := h.skill("convert-media", "convert.agi", c.args)["errorMsg"].(string); !strings.Contains(msg, c.want) {
			t.Errorf("%v: %q, want %q", c.args, msg, c.want)
		}
	}
}
