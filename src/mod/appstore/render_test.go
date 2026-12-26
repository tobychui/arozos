package appstore

import (
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// testPlace is a server with an empty data folder
func testPlace(t *testing.T) Place {
	t.Helper()
	return Place{DataDir: t.TempDir(), TimeZone: "Europe/Vienna", UserID: 1001, GroupID: 1002}
}

// service writes a compose file with one service
func service(lines ...string) string {
	return "name: Test.App\nservices:\n  app:\n    image: example/app\n    " + strings.Join(lines, "\n    ") +
		"\nx-casaos:\n  main: app\n  title: Test\n"
}

func TestMergeKeys(t *testing.T) {
	content := `name: merged
x-shared: &shared
  image: example/shared
  ports: ['8080:80']
  volumes: ['/DATA/AppData/note:/data']
x-env: &env {A: from-first, B: from-first}
x-more: &more {B: from-second, C: from-second}
services:
  one:
    <<: *shared
    environment:
      <<: [*env, *more]
      A: own
  two:
    <<: *shared
    image: example/two
x-casaos:
  title: Merged
`
	place := testPlace(t)
	p, err := openProject(content)
	if err != nil {
		t.Fatal(err)
	}
	ports, mounts := p.ports(), p.mounts()
	if len(ports) != 2 || len(mounts) != 2 {
		t.Fatalf("%d ports, %d mounts", len(ports), len(mounts))
	}
	if first, second := mapText(p.services[0].node, "image"), mapText(p.services[1].node, "image"); first != "example/shared" || second != "example/two" {
		t.Errorf("images %q and %q", first, second)
	}
	settings := []string{}
	for _, setting := range p.environment() {
		settings = append(settings, setting.name+"="+setting.value)
	}
	sort.Strings(settings)
	if got := strings.Join(settings, ","); got != "A=own,B=from-first,C=from-second" {
		t.Errorf("settings = %s", got)
	}

	//What is changed for one service stays as it was for the other
	result := render(t, content, place, Answers{Ports: map[string]string{"one/80/tcp": "9000"}, Folders: map[string]string{"two:/data": ""}})
	published := []string{}
	for _, port := range result.ports() {
		published = append(published, port.service+" "+port.published)
	}
	if got := strings.Join(published, ","); got != "one 9000,two 8080" {
		t.Errorf("ports = %s", got)
	}
	mounts = result.mounts()
	if len(mounts) != 1 || mounts[0].service != "one" || mounts[0].source != filepath.Join(place.DataDir, "AppData", "note") {
		t.Errorf("mounts = %+v", mounts)
	}
	if text, err := result.text(); err != nil || strings.Contains(text, "<<") || strings.Contains(text, "*shared") {
		t.Errorf("references are left: %v\n%s", err, text)
	}
}

func TestReferencesThatStandForTooMuch(t *testing.T) {
	bomb := "a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n"
	for i := 1; i < 8; i++ {
		previous := "*a" + strconv.Itoa(i-1)
		bomb += "a" + strconv.Itoa(i) + ": &a" + strconv.Itoa(i) + " [" + strings.Repeat(previous+", ", 9) + previous + "]\n"
	}
	for name, content := range map[string]string{
		"many":   bomb + "services: {app: {image: x, command: *a7}}\n",
		"itself": "services: {app: &app {image: x, labels: [*app]}}\n",
		"merge":  "x-list: &list [a]\nservices: {app: {<<: *list, image: x}}\n",
	} {
		if _, err := openProject(content); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// render fills in answers and reads the result back
func render(t *testing.T, content string, place Place, answers Answers) *project {
	t.Helper()
	if answers.Name == "" {
		answers.Name = "test"
	}
	text, problems, err := renderCompose(content, place, answers)
	if err != nil || len(problems) > 0 {
		t.Fatalf("renderCompose: %v %v", err, problems)
	}
	if strings.Contains(text, storeKey) {
		t.Errorf("a store block is left in\n%s", text)
	}
	p, err := openProject(text)
	if err != nil {
		t.Fatalf("the result cannot be read: %v\n%s", err, text)
	}
	return p
}

func TestProjectName(t *testing.T) {
	tests := map[string]string{
		"ghost":                          "ghost",
		"linuxserver-changedetection.io": "linuxserver-changedetection-io",
		"Note Pad":                       "note-pad",
		"--x--":                          "x",
		"記事本":                            "app",
		"":                               "app",
		strings.Repeat("a", 80):          strings.Repeat("a", maxNameLength),
	}
	for wanted, want := range tests {
		if got := projectName(wanted); got != want || !validProjectName(got) {
			t.Errorf("projectName(%q) = %q, want %q", wanted, got, want)
		}
	}
	for _, name := range []string{"", "A", "a.b", "../x", "-a", strings.Repeat("a", 51)} {
		if validProjectName(name) {
			t.Errorf("%q is taken as a valid name", name)
		}
	}
}

func TestSubstitute(t *testing.T) {
	values := map[string]string{"PUID": "1000", "TZ": "Asia/Taipei", "PASS": "a$b"}
	tests := map[string]string{
		"$PUID":                 "1000",
		"${PUID}:${PUID}":       "1000:1000",
		"${PUID:-501}":          "1000",
		"${PUID-501}":           "1000",
		"$PUIDX":                "$PUIDX",
		"$$PUID":                "$$PUID",
		"$$$PUID":               "$$1000",
		"${OTHER:-x} $TZ":       "${OTHER:-x} Asia/Taipei",
		"$PASS":                 "a$$b",
		"${PUID:+set}":          "${PUID:+set}",
		"no variable, 5$ and $": "no variable, 5$ and $",
	}
	for text, want := range tests {
		if got := substitute(text, values); got != want {
			t.Errorf("substitute(%q) = %q, want %q", text, got, want)
		}
	}
}

func TestParsePort(t *testing.T) {
	tests := []struct{ text, ip, published, target, protocol string }{
		{"80", "", "", "80", ""},
		{"8080:80", "", "8080", "80", ""},
		{"53:53/udp", "", "53", "53", "udp"},
		{"127.0.0.1:8080:80", "127.0.0.1", "8080", "80", ""},
		{"[::1]:8080:80/tcp", "::1", "8080", "80", "tcp"},
		{"6881-6889:6881-6889", "", "6881-6889", "6881-6889", ""},
		{"127.0.0.1::80", "127.0.0.1", "", "80", ""},
	}
	for _, test := range tests {
		ip, published, target, protocol := parsePort(test.text)
		if ip != test.ip || published != test.published || target != test.target || protocol != test.protocol {
			t.Errorf("parsePort(%q) = %q %q %q %q", test.text, ip, published, target, protocol)
		}
	}
}

func TestRenderPorts(t *testing.T) {
	content := service("ports:", "  - 8080:80", "  - '53:53/udp'", "  - {target: 443, published: 8443, protocol: tcp, mode: host}",
		"  - 127.0.0.1:9000:9000", "  - 7000-7002:7000-7002", "  - '81'")
	p := render(t, content, testPlace(t), Answers{Ports: map[string]string{
		"app/80/tcp":        "8081",
		"app/443/tcp":       "9443",
		"app/9000/tcp":      "9001",
		"app/7000-7002/tcp": "7100-7102",
		"app/53/udp":        "",
		"app/81/tcp":        "81",
	}})
	got := []string{}
	for _, port := range p.ports() {
		got = append(got, port.hostIP+"|"+port.published+"|"+port.target+"|"+port.protocol)
	}
	want := []string{"|8081|80|tcp", "|9443|443|tcp", "127.0.0.1|9001|9000|tcp", "|7100-7102|7000-7002|tcp", "|81|81|tcp"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ports = %v, want %v", got, want)
	}
	//What the store does not know about stays
	if text, _ := p.text(); !strings.Contains(text, "mode: host") {
		t.Errorf("a setting got lost\n%s", text)
	}
	for _, bad := range []string{"0", "70000", "web", "7100", "7100-7105", "8080:80"} {
		_, problems, _ := renderCompose(content, testPlace(t), Answers{Name: "test", Ports: map[string]string{"app/7000-7002/tcp": bad}})
		if len(problems) != 1 || problems[0].Code != "badport" {
			t.Errorf("port %q: problems = %v", bad, problems)
		}
	}
}

func TestLastPortAndFolderRemoved(t *testing.T) {
	content := service("ports: ['80:80']", "volumes: ['/DATA/AppData/x:/x']")
	p := render(t, content, testPlace(t), Answers{Ports: map[string]string{"app/80/tcp": ""}, Folders: map[string]string{"app:/x": ""}})
	if mapValue(p.services[0].node, "ports") != nil || mapValue(p.services[0].node, "volumes") != nil {
		t.Errorf("an empty list is left behind")
	}
}

func TestRenderFolders(t *testing.T) {
	place := testPlace(t)
	other := filepath.Join(t.TempDir(), "Films & $$$ more")
	content := service("volumes:",
		"  - /DATA/AppData/$AppID/config:/config:rw",
		"  - ./logs:/logs",
		"  - ../../../../up:/up",
		"  - cache:/cache",
		"  - /DATA/Media/Movies:/movies:ro",
		"  - /DATA/../secret:/secret",
		"  - {type: bind, source: /DATA, target: /all, bind: {propagation: rslave}}",
		"  - {type: tmpfs, target: /tmp}")
	p := render(t, content, place, Answers{Folders: map[string]string{"app:/movies": other}})
	got := map[string]string{}
	for _, mount := range p.mounts() {
		got[mount.target] = unescapeDollar(mount.source)
		if mount.target == "/movies" && !mount.readOnly {
			t.Errorf("the read only folder became writable")
		}
	}
	apps := filepath.Join(place.DataDir, "AppData", "test")
	want := map[string]string{
		"/config": filepath.Join(apps, "config"),
		"/logs":   filepath.Join(apps, "logs"),
		"/up":     filepath.Join(apps, "up"),
		"/movies": other,
		"/secret": "/secret",
		"/all":    place.DataDir,
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("folders = %v\nwant %v", got, want)
	}
	text, _ := p.text()
	for _, kept := range []string{"cache:/cache", "propagation: rslave", "type: tmpfs"} {
		if !strings.Contains(text, kept) {
			t.Errorf("%q got lost\n%s", kept, text)
		}
	}
	for _, bad := range []string{"relative/folder", "two\nlines"} {
		_, problems, _ := renderCompose(content, place, Answers{Name: "test", Folders: map[string]string{"app:/config": bad}})
		if len(problems) != 1 || problems[0].Code != "badfolder" {
			t.Errorf("folder %q: problems = %v", bad, problems)
		}
	}
}

func TestFolderWithColonTurnsLong(t *testing.T) {
	source := "D:" + `\Apps\x`
	p, err := openProject(service("volumes: ['/DATA/x:/x:ro,Z,rslave']"))
	if err != nil {
		t.Fatal(err)
	}
	p.mounts()[0].change(source)
	text, _ := p.text()
	p, err = openProject(text)
	if err != nil {
		t.Fatal(err)
	}
	mount := p.mounts()[0]
	bind := mapValue(resolveAlias(mount.item), "bind")
	if mount.source != source || mount.target != "/x" || !mount.readOnly ||
		mapText(bind, "selinux") != "Z" || mapText(bind, "propagation") != "rslave" {
		t.Errorf("mount = %+v\n%s", mount, text)
	}
}

func TestSplitVolume(t *testing.T) {
	windows := "C:" + `\a`
	tests := []struct{ text, source, target, options string }{
		{"/a:/b", "/a", "/b", ""},
		{"/a:/b:ro,z", "/a", "/b", "ro,z"},
		{"/only", "", "/only", ""},
		{"name:/b", "name", "/b", ""},
		{windows + ":/b:ro", windows, "/b", "ro"},
	}
	for _, test := range tests {
		source, target, options := splitVolume(test.text)
		if source != test.source || target != test.target || options != test.options {
			t.Errorf("splitVolume(%q) = %q %q %q", test.text, source, target, options)
		}
	}
}

func TestRenderEnvironment(t *testing.T) {
	content := `services:
  app:
    image: example/app
    user: $PUID:$PGID
    environment:
      TZ: $TZ
      PASSWORD: casaos
      LITERAL: a$$b
      RULE: ${OTHER:-x}
      EMPTY:
      NUMBER: 8080
      FLAG: "yes"
  list:
    image: example/list
    environment:
      - PASSWORD=casaos
      - PUID=$PUID
      - BARE
`
	p := render(t, content, testPlace(t), Answers{Environment: map[string]string{
		"app/PASSWORD":  `p$HOME'"#: x`,
		"app/LITERAL":   "a$b",
		"app/RULE":      "${OTHER:-x}",
		"app/NUMBER":    "9090",
		"list/PASSWORD": "a=b$c",
	}})
	got := map[string]string{}
	for _, setting := range p.environment() {
		got[setting.key] = setting.value
	}
	want := map[string]string{
		"app/TZ": "Europe/Vienna", "app/PASSWORD": `p$$HOME'"#: x`, "app/LITERAL": "a$$b", "app/RULE": "${OTHER:-x}",
		"app/EMPTY": "", "app/NUMBER": "9090", "app/FLAG": "yes",
		"list/PASSWORD": "a=b$$c", "list/PUID": "1001", "list/BARE": "",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("environment = %v\nwant %v", got, want)
	}
	if user := mapText(p.services[0].node, "user"); user != "1001:1002" {
		t.Errorf("user = %q", user)
	}
	//Compose refuses a number where it expects a text, and reads yes as true
	for i, node := 0, mapValue(p.services[0].node, "environment"); i+1 < len(node.Content); i += 2 {
		if name := node.Content[i].Value; name != "EMPTY" && node.Content[i+1].ShortTag() != "!!str" {
			t.Errorf("%s is a %s", name, node.Content[i+1].ShortTag())
		}
	}
	if mapValue(p.services[1].node, "environment").Content[2].Value != "BARE" {
		t.Errorf("a setting without a value got one")
	}
}

func TestSamePortInsideAndOutside(t *testing.T) {
	content := strings.Replace(service("ports: ['8080:8080', '6881:6881', '6881:6881/udp']",
		"environment: {WEBUI_PORT: '', TORRENTING_PORT: ''}"), "example/app", "example/qbittorrent:5", 1)
	ports := map[string]string{"app/8080/tcp": "8081", "app/6881/tcp": "6881", "app/6881/udp": "6881"}

	state := func(p *project) string {
		result := []string{}
		for _, port := range p.ports() {
			result = append(result, port.published+":"+port.target)
		}
		for _, setting := range p.environment() {
			result = append(result, setting.name+"="+setting.value)
		}
		return strings.Join(result, " ")
	}
	answers := Answers{Ports: ports, Environment: map[string]string{"app/WEBUI_PORT": ""}}
	if got := state(render(t, content, testPlace(t), answers)); got != "8081:8081 6881:6881 6881:6881 WEBUI_PORT=8081 TORRENTING_PORT=" {
		t.Errorf("a changed port gives %s", got)
	}
	ports["app/6881/tcp"], ports["app/6881/udp"] = "6882", "6882"
	if got := state(render(t, content, testPlace(t), answers)); got != "8081:8081 6882:6882 6882:6882 WEBUI_PORT=8081 TORRENTING_PORT=6882" {
		t.Errorf("changed ports give %s", got)
	}
	//An administrator who sets it decides
	answers.Environment["app/WEBUI_PORT"] = "8080"
	if got := state(render(t, content, testPlace(t), answers)); !strings.HasPrefix(got, "8081:8080 ") {
		t.Errorf("a setting by hand gives %s", got)
	}
	//Other apps only change outside
	if got := state(render(t, strings.Replace(content, "qbittorrent", "other", 1), testPlace(t), Answers{Ports: ports})); !strings.HasPrefix(got, "8081:8080 ") {
		t.Errorf("another app gives %s", got)
	}
}

func TestRenderKeepsUnknownContent(t *testing.T) {
	content := `# A comment
x-common: &common
  restart: unless-stopped
services:
  app:
    <<: *common
    image: example/app
    healthcheck:
      test: ["CMD-SHELL", "test $$(date +%s) -gt 0"]
    x-casaos: {envs: []}
networks:
  back: {driver: bridge}
x-casaos: {main: app}
`
	p := render(t, content, testPlace(t), Answers{})
	text, _ := p.text()
	for _, part := range []string{"# A comment", "x-common:", "test $$(date +%s) -gt 0", "driver: bridge", "name: \"test\""} {
		if !strings.Contains(text, part) {
			t.Errorf("%q got lost\n%s", part, text)
		}
	}
	//What was merged in is written out in the service
	if strings.Count(text, "restart: unless-stopped") != 2 || strings.Contains(text, "<<") {
		t.Errorf("the merged setting is not written out\n%s", text)
	}
}

func TestOpenProjectRefuses(t *testing.T) {
	for _, content := range []string{"", "text", "- a", "services:", "services: [a]", "services: {}", "a: b", "a: [", "\x00"} {
		if _, err := openProject(content); err == nil {
			t.Errorf("%q was accepted", content)
		}
	}
	//Values of a wrong kind are passed over
	p, err := openProject("services:\n  a: text\n  b:\n    ports: {a: b}\n    volumes: text\n    environment: 5\n  c:\n    ports: [[1], {target: [1]}, null, '', x:y]\n    volumes: [[1], null, {type: bind}, '']\n    environment: [[1], null, '=x']\n")
	if err != nil {
		t.Fatal(err)
	}
	if n := len(p.ports()) + len(p.mounts()) + len(p.environment()); n != 0 {
		t.Errorf("%d entries read from nonsense", n)
	}
}

// Every way to damage a file must end in an error or a result, never a panic
func TestDamagedFilesDoNotPanicWhenRendered(t *testing.T) {
	content := service("ports: ['8080:80', {target: 1, published: 2}]", "volumes: ['/DATA/a:/a', {type: bind, source: ./b, target: /b}]", "environment: {A: $TZ}")
	place := testPlace(t)
	for i := range content {
		for _, c := range []string{"", ":", "\n", "&a ", "*a", "[", "{", "$", "0"} {
			text, _, err := renderCompose(content[:i]+c+content[i+1:], place, Answers{Name: "test"})
			if err != nil {
				continue
			}
			if p, err := openProject(text); err == nil {
				p.access(place.DataDir, nil)
			}
		}
	}
}

func TestAliasedEntriesAreChangedOnce(t *testing.T) {
	content := "services:\n  a:\n    image: x\n    environment: &env {PASSWORD: old}\n  b:\n    image: y\n    environment: *env\n"
	p := render(t, content, testPlace(t), Answers{Environment: map[string]string{"a/PASSWORD": "new$", "b/PASSWORD": "new$"}})
	for _, setting := range p.environment() {
		if setting.value != "new$$" {
			t.Errorf("%s = %q", setting.key, setting.value)
		}
	}
}

func TestSetTextAndRemove(t *testing.T) {
	node := &yaml.Node{}
	yaml.Unmarshal([]byte("a: 1\nb: 2\nc: 3"), node)
	setText(node.Content[0], "b", "5")
	setText(node.Content[0], "d", "6")
	removeKey(node.Content[0], "a")
	removeKey(node.Content[0], "missing")
	if text, _ := yaml.Marshal(node); string(text) != "b: \"5\"\nc: 3\nd: \"6\"\n" {
		t.Errorf("result = %q", text)
	}
}
