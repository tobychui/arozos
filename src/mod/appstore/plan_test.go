package appstore

import (
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// hostFolder makes a path of a Linux server from its parts
func hostFolder(parts ...string) string {
	return "/" + strings.Join(parts, "/")
}

// emptyServer has nothing on it but the ports in users
func emptyServer(users map[string]string) surroundings {
	return surroundings{
		names: map[string]bool{}, containers: map[string]bool{},
		portUser: func(port int, protocol string) string { return users[portKey(port, protocol)] },
	}
}

func planFor(t *testing.T, content string, place Place, around surroundings) *Plan {
	t.Helper()
	plan, err := makePlan(content, &App{Folder: "TestApp", Title: Text{"en_us": "Test"}}, place, around, "en-us")
	if err != nil {
		t.Fatalf("makePlan: %v", err)
	}
	return plan
}

func TestFreePort(t *testing.T) {
	tests := []struct {
		wanted int
		taken  []int
		want   int
	}{
		{8080, nil, 8080},
		{8080, []int{8080, 8081}, 8082},
		{80, []int{80}, 8080},
		{80, []int{80, 8080}, 8081},
		{443, []int{443}, 8443},
		{5059, []int{5059}, 5062}, //Browsers refuse 5060 and 5061
		{65535, []int{65535}, 0},
	}
	for _, test := range tests {
		got := freePort(test.wanted, func(port int) bool {
			for _, taken := range test.taken {
				if port == taken {
					return true
				}
			}
			return false
		})
		if got != test.want {
			t.Errorf("freePort(%d, %v) = %d, want %d", test.wanted, test.taken, got, test.want)
		}
	}
}

func TestPortListening(t *testing.T) {
	listener, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Skip(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if !portListening(port, "tcp") {
		t.Errorf("a port in use counts as free")
	}
	listener.Close()
	if portListening(port, "tcp") {
		t.Errorf("a free port counts as in use")
	}
	connection, err := net.ListenPacket("udp", ":0")
	if err != nil {
		t.Skip(err)
	}
	defer connection.Close()
	if !portListening(connection.LocalAddr().(*net.UDPAddr).Port, "udp") {
		t.Errorf("a udp port in use counts as free")
	}
}

func TestPlanPortsOfSeveralServices(t *testing.T) {
	content := "name: two\nservices:\n" +
		"  web: {image: x, ports: ['80', '9000:90', '53:53']}\n" +
		"  api: {image: x, ports: ['80', '9000:90', '53:53/udp']}\n" +
		"x-casaos: {title: Two}\n"
	plan := planFor(t, content, testPlace(t), emptyServer(nil))
	got := map[string]string{}
	for _, port := range plan.Ports {
		got[port.Key] = port.Value
	}
	want := map[string]string{
		"web/80/tcp": "80", "api/80/tcp": "8080",
		"web/90/tcp": "9000", "api/90/tcp": "9001",
		"web/53/tcp": "53", "api/53/udp": "53", //Different protocols do not clash
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ports = %v\nwant %v", got, want)
	}
}

func TestPlanPorts(t *testing.T) {
	content := service("ports: ['8080:8080', '6881:6881', '6881:6881/udp', '7000-7002:7000-7002', '80']") + "  port_map: 8080\n"
	around := emptyServer(map[string]string{"8080/tcp": "ArozOS", "6881/udp": "torrent", "7001/tcp": "x"})
	plan := planFor(t, content, testPlace(t), around)
	got := map[string]string{}
	for _, port := range plan.Ports {
		got[port.Key] = port.Wanted + ">" + port.Value
	}
	want := map[string]string{
		"app/8080/tcp":      "8080>8081",
		"app/6881/tcp":      "6881>6882", //Moves with the udp one
		"app/6881/udp":      "6881>6882",
		"app/7000-7002/tcp": "7000-7002>7002-7004",
		"app/80/tcp":        "80>80",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ports = %v\nwant %v", got, want)
	}
	if plan.WebKey != "app/8080/tcp" || plan.Web.Port != 8081 || plan.Web.Path != "/" || plan.Web.Secure {
		t.Errorf("web = %q %+v", plan.WebKey, plan.Web)
	}
}

func TestWebPort(t *testing.T) {
	two := "ports: ['3000:80', '4000:81', '5000:82/udp']"
	described := two + "\n    x-casaos: {ports: [{container: 81, description: {en_US: Web interface}}]}"
	tests := []struct {
		name, service, store, want string
		port                       int
	}{
		{"named", two, "port_map: 4000", "app/81/tcp", 4000},
		{"named by the container port", two, "port_map: 81", "app/81/tcp", 4000},
		{"not published", two, "port_map: 9999", "", 0},
		{"only udp", two, "port_map: 5000", "", 0},
		{"not named, several", two, "", "", 0},
		{"not named, described", described, "", "app/81/tcp", 4000},
		{"not named, one", "ports: ['3000:80', '53:53/udp']", "", "app/80/tcp", 3000},
		{"host network", "network_mode: host", "port_map: 8096", "", 8096},
	}
	for _, test := range tests {
		plan := planFor(t, service(test.service)+"  "+test.store+"\n", testPlace(t), emptyServer(nil))
		if plan.WebKey != test.want || plan.Web.Port != test.port {
			t.Errorf("%s: %q %d, want %q %d", test.name, plan.WebKey, plan.Web.Port, test.want, test.port)
		}
	}
}

func TestHTTPSPort(t *testing.T) {
	both := "ports: ['3000:3000', '3001:3001']"
	tests := []struct {
		name, image, ports, want string
	}{
		{"desktop program", "linuxserver/audacity:4.0.2", both, "app/3001/tcp"},
		{"other registry", "lscr.io/linuxserver/chromium:latest", both, "app/3001/tcp"},
		{"other ports of the server", "linuxserver/audacity", "ports: ['8000:3000', '8001:3001', '9000:9000']", "app/3001/tcp"},
		{"only http", "linuxserver/grafana", "ports: ['3000:3000']", ""},
		{"only on the server side", "linuxserver/heimdall", "ports: ['3000:80', '3001:443']", ""},
		{"udp", "linuxserver/x", "ports: ['3000:3000', '3001:3001/udp']", ""},
		{"somebody else's", "example/linuxserver:1", both, ""},
	}
	for _, test := range tests {
		content := strings.Replace(service(test.ports), "example/app", test.image, 1) + "  port_map: 3000\n"
		plan := planFor(t, content, testPlace(t), emptyServer(nil))
		if plan.SecureKey != test.want {
			t.Errorf("%s: %q, want %q", test.name, plan.SecureKey, test.want)
		}
		//It is only a hint: what the store names stays the default
		if test.want != "" && (plan.WebKey != "app/3000/tcp" || plan.Web.Secure) {
			t.Errorf("%s: the default changed to %q %+v", test.name, plan.WebKey, plan.Web)
		}
	}
}

func TestStartPath(t *testing.T) {
	tests := map[string]string{
		"": "/", "/": "/", "admin": "/admin", "/vnc.html?resize=remote&autoconnect=1": "/vnc.html?resize=remote&autoconnect=1",
		"//evil.example": "/evil.example", "https://evil.example": "/", `/\evil`: "/", "/a\"b": "/", "/a b": "/",
	}
	for index, want := range tests {
		if got := startPath(index); got != want {
			t.Errorf("startPath(%q) = %q, want %q", index, got, want)
		}
	}
}

func TestPlanFolders(t *testing.T) {
	place := testPlace(t)
	apps := filepath.Join(place.DataDir, "AppData")
	os.MkdirAll(filepath.Join(apps, "note", "db", "files"), 0755)
	around := emptyServer(nil)
	around.folders = []usedFolder{{path: filepath.Join(apps, "shared", "config")}, {path: filepath.Join(apps, "shared-2")}}
	content := service("volumes: ['/DATA/AppData/note/db:/db', '/DATA/AppData/shared/config:/config', '/DATA/AppData/shared/log:/log', '/DATA/Media:/media', '/dev/input:/input']")
	plan := planFor(t, content, place, around)
	got := map[string]string{}
	for _, folder := range plan.Folders {
		got[folder.Target] = folder.Value
		if folder.HasData != (folder.Target == "/db") {
			t.Errorf("%s: HasData = %v", folder.Target, folder.HasData)
		}
	}
	want := map[string]string{
		"/db": filepath.Join(apps, "note", "db"),
		//Another app uses it
		"/config": filepath.Join(apps, "shared-3", "config"),
		"/log":    filepath.Join(apps, "shared-3", "log"),
		"/media":  filepath.Join(place.DataDir, "Media"),
		"/input":  "/dev/input",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("folders = %v\nwant %v", got, want)
	}
}

func TestPlanSettings(t *testing.T) {
	content := service("environment: {TZ: $TZ, DB_PASSWORD: casaos, API: a$$b}",
		"x-casaos: {envs: [{container: DB_PASSWORD, description: {en_US: The password, zh_TW: 密碼}}]}")
	plan := planFor(t, content, testPlace(t), emptyServer(nil))
	if len(plan.Settings) != 3 {
		t.Fatalf("settings = %+v", plan.Settings)
	}
	if s := plan.Settings[0]; s.Value != "Europe/Vienna" || s.Secret {
		t.Errorf("TZ = %+v", s)
	}
	if s := plan.Settings[1]; !s.Secret || s.Description != "The password" {
		t.Errorf("password = %+v", s)
	}
	if s := plan.Settings[2]; s.Value != "a$b" {
		t.Errorf("API = %+v", s)
	}
}

func TestIsSecret(t *testing.T) {
	yes := [][2]string{{"MYSQL_ROOT_PASSWORD", "casaos"}, {"DB_PASS", "x"}, {"SECRET_KEY", "change-me"}, {"API_TOKEN", "0123456789"}, {"database__connection__password", "casaos"},
		{"APP_KEY", "0123456789abcdef0123456789abcdef"}, {"X_ADMIN_KEY", "casaos"}}
	no := [][2]string{{"PASSWORD", ""}, {"PASSWORD_FILE", "/run/x"}, {"TOKEN_TTL", "3600"}, {"DISABLE_PASSWORD_LOGIN", "x"},
		{"PASSWORD_ENABLED", "true"}, {"USER", "casaos"}, {"SECRET", "${X}"}, {"PASSWORD_RESET", "false"}, {"PASS_COUNT", "3"},
		{"KEYBOARD", "us"}, {"X_API_KEY", "change-me"}}
	for _, item := range yes {
		if !isSecret(item[0], item[1]) {
			t.Errorf("%v is no secret", item)
		}
	}
	for _, item := range no {
		if isSecret(item[0], item[1]) {
			t.Errorf("%v is a secret", item)
		}
	}
}

func TestPlanName(t *testing.T) {
	around := emptyServer(nil)
	around.names = map[string]bool{"test-app": true, "test-app-2": true}
	if plan := planFor(t, service("restart: always"), testPlace(t), around); plan.Name != "test-app-3" {
		t.Errorf("name = %q", plan.Name)
	}
	long := strings.Repeat("a", maxNameLength)
	if name := uniqueName(long, func(name string) bool { return name == long }); !validProjectName(name) {
		t.Errorf("%q is not valid", name)
	}
}

func TestOwnFolder(t *testing.T) {
	data := t.TempDir()
	tests := map[string]string{
		filepath.Join(data, "AppData", "ghost"):       "ghost",
		filepath.Join(data, "AppData", "ghost", "db"): "ghost",
		filepath.Join(data, "AppData"):                "",
		filepath.Join(data, "AppDataOther", "x"):      "",
		filepath.Join(data, "Media"):                  "",
		data + "/AppData/../Media/x":                  "",
		data + "/AppData/a/../b/c":                    "b",
		data:                                          "",
	}
	for source, want := range tests {
		if got := ownFolder(data, source); got != want {
			t.Errorf("ownFolder(%q) = %q, want %q", source, got, want)
		}
	}
}

func TestAccess(t *testing.T) {
	data, drive := t.TempDir(), t.TempDir()
	socket := hostFolder("var", "run", "docker.sock")
	clock := hostFolder("etc", "localtime")
	pipe := `\\.\pipe\docker_engine`
	tests := []struct {
		name  string
		lines string
		want  string //Kind and detail, ! for danger
	}{
		{"plain", "restart: always", ""},
		{"privileged", "privileged: true", "!privileged "},
		{"not privileged", "privileged: false", ""},
		{"host network", "network_mode: host", "!hostnetwork "},
		{"other network", "network_mode: bridge", ""},
		{"another container", "network_mode: container:vpn", "!container vpn"},
		{"own network", "network_mode: service:vpn", ""},
		{"processes", "pid: host", "!namespace pid"},
		{"capabilities", "cap_add: [NET_ADMIN, CHOWN, CAP_KILL]", "!capability NET_ADMIN"},
		{"security", "security_opt: ['seccomp:unconfined', 'no-new-privileges:true']", "!unconfined seccomp:unconfined"},
		{"device", "devices: ['/dev/dri:/dev/dri']", "!device /dev/dri"},
		{"device, long", "devices: [{source: /dev/ttyUSB0, target: /dev/tty}]", "!device /dev/ttyUSB0"},
		{"graphics card", "deploy: {resources: {reservations: {devices: [{capabilities: [gpu]}]}}}", "!device GPU"},
		{"docker", "volumes: ['" + socket + ":/x']", "!docker " + socket},
		{"docker, read only", "volumes: ['" + socket + ":/x:ro']", "!docker " + socket},
		{"docker on Windows", "volumes: [{type: npipe, source: '" + pipe + "', target: /x}]", "!docker " + pipe},
		{"own data", "volumes: [{type: bind, source: '" + filepath.Join(data, "AppData", "x") + "', target: /x}]", ""},
		{"all data", "volumes: [{type: bind, source: '" + data + "', target: /x}]", "!alldata " + data},
		{"every app", "volumes: [{type: bind, source: '" + filepath.Join(data, "AppData") + "', target: /x}]", "!alldata " + filepath.Join(data, "AppData")},
		{"a drive", "volumes: [{type: bind, source: '" + filepath.Join(drive, "Films") + "', target: /x}]", "folder " + filepath.Join(drive, "Films")},
		{"elsewhere", "volumes: ['/srv/x:/x']", "!folder /srv/x"},
		{"everything", "volumes: ['/:/x:ro']", "!folder /"},
		{"clock", "volumes: ['" + clock + ":/x:ro']", ""},
		{"writable clock", "volumes: ['" + clock + ":/x']", "!folder " + clock},
		{"time zone name", "volumes: ['/etc/timezone:/etc/timezone:ro']", ""},
		{"private folder of that name", "volumes: ['/srv/private/timezone:/secrets:ro']", "!folder /srv/private/timezone"},
		{"private file of that name", "volumes: ['/home/x/localtime:/x:ro']", "!folder /home/x/localtime"},
		{"volume", "volumes: ['cache:/x']", ""},
		{"new setting", "use_api_socket: true", "!setting use_api_socket"},
		{"build", "build: .", "!setting build"},
		{"nothing set", "provider:", ""},
		{"extension", "x-other: 1", ""},
	}
	for _, test := range tests {
		p, err := openProject(service(test.lines))
		if err != nil {
			t.Errorf("%s: %v", test.name, err)
			continue
		}
		got := []string{}
		for _, item := range p.access(data, []string{drive}) {
			text := item.Kind + " " + item.Detail
			if item.Danger {
				text = "!" + text
			}
			got = append(got, text)
		}
		if strings.Join(got, ",") != test.want {
			t.Errorf("%s: %v, want %q", test.name, got, test.want)
		}
	}
}

func TestAccessOfSections(t *testing.T) {
	content := `services: {app: {image: x}}
volumes:
  plain:
  root: {driver_opts: {type: none, o: bind, device: /}}
  other: {external: true}
secrets: {key: {file: /srv/key}, home: {environment: HOME}}
configs: {inline: {content: abc}}
networks: {default: {driver: bridge}}
include: [other.yml]
`
	p, err := openProject(content)
	if err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, item := range p.access(t.TempDir(), nil) {
		got = append(got, item.Kind+" "+item.Detail)
	}
	want := []string{"folder /", "volume other", "folder /srv/key", "setting secrets: HOME", "setting include"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("access = %v, want %v", got, want)
	}
}

func TestAccessOfNamedVolumes(t *testing.T) {
	tests := []struct {
		name, volume string
		want         string //Detail of the warning, "" for none
	}{
		{"made by compose", "cache:", ""},
		{"its own name written out", "cache: {name: note_cache}", ""},
		{"another project's volume", "cache: {name: other_db}", "other_db"},
		{"a name of its own", "cache: {name: shared}", "shared"},
		{"external", "cache: {external: true}", "cache"},
		{"external by name", "cache: {external: true, name: other_db}", "other_db"},
		{"external, old form", "cache: {external: {name: other_db}}", "other_db"},
		{"not external", "cache: {external: false}", ""},
		//As `docker compose config --format json` writes them
		{"resolved default", `cache: {"name": "note_cache"}`, ""},
		{"resolved external", `cache: {"name": "other_db", "external": true}`, "other_db"},
	}
	for _, test := range tests {
		p, err := openProject("name: note\nservices: {app: {image: x, volumes: ['cache:/x']}}\nvolumes:\n  " + test.volume + "\n")
		if err != nil {
			t.Errorf("%s: %v", test.name, err)
			continue
		}
		got := []string{}
		for _, item := range p.access(t.TempDir(), nil) {
			if item.Kind != accessVolume || !item.Danger {
				t.Errorf("%s: unexpected %+v", test.name, item)
			}
			got = append(got, item.Detail)
		}
		if strings.Join(got, ",") != test.want {
			t.Errorf("%s: %v, want %q", test.name, got, test.want)
		}
	}
}

func TestSharedDataThroughABoundVolume(t *testing.T) {
	place := testPlace(t)
	folder := filepath.Join(place.DataDir, "AppData", "other")
	around := emptyServer(nil)
	around.folders = []usedFolder{{path: folder, stack: "other"}}
	result, err := reviewCompose("name: note\nservices: {app: {image: x, volumes: ['cache:/x']}}\n"+
		"volumes:\n  cache: {driver_opts: {type: none, o: bind, device: '"+folder+"'}}\n", place, around, WebPage{})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.access) != 1 || result.access[0].Kind != accessShared || result.access[0].By != "other" {
		t.Errorf("access = %+v", result.access)
	}
}

func TestReviewCompose(t *testing.T) {
	place := testPlace(t)
	around := emptyServer(map[string]string{"8080/tcp": "ArozOS"})
	around.containers["taken"] = true
	config := filepath.Join(place.DataDir, "AppData", "x", "traefik.toml")
	missing := filepath.Join(place.DataDir, "AppData", "x", ".minetest")
	device := hostFolder("dev", "no-such-device")
	tests := []struct {
		name, lines string
		web         int
		want        string
	}{
		{"fine", "ports: ['8081:80']", 8081, ""},
		{"port in use", "ports: ['8080:80']", 0, "portused 8080 ArozOS"},
		{"port twice", "ports: ['8081:80', '8081:81']", 0, "portrepeated 8081 "},
		{"twice on other addresses", "ports: ['127.0.0.1:8081:80', '127.0.0.2:8081:81']", 0, ""},
		{"tcp and udp", "ports: ['8081:80', '8081:80/udp']", 0, ""},
		{"in a range", "ports: ['8079-8081:80-82']", 0, "portused 8080 ArozOS"},
		{"no such page", "ports: ['8081:80']", 9000, "webport 9000 "},
		{"page on udp", "ports: ['8081:80/udp']", 8081, "webport 8081 "},
		{"host network", "network_mode: host", 9000, ""},
		{"container name", "container_name: taken", 0, "containername taken "},
		{"missing file", "volumes: [{type: bind, source: '" + config + "', target: /traefik.toml}]", 0, "missingfile " + config + " "},
		{"missing folder", "volumes: [{type: bind, source: '" + missing + "', target: /.minetest}]", 0, ""},
		{"docker socket", "volumes: ['" + hostFolder("no", "docker.sock") + ":/x']", 0, ""},
		{"system folder", "volumes: ['" + device + ":/x']", 0, "missingfolder " + device + " "},
	}
	for _, test := range tests {
		if test.name == "system folder" && runtime.GOOS == "windows" {
			continue //Such a path is in Docker's own Linux there
		}
		result, err := reviewCompose(service(test.lines), place, around, WebPage{Port: test.web})
		if err != nil {
			t.Errorf("%s: %v", test.name, err)
			continue
		}
		got := []string{}
		for _, problem := range result.problems {
			got = append(got, problem.Code+" "+problem.Detail+" "+problem.By)
		}
		if strings.Join(got, ",") != test.want {
			t.Errorf("%s: %v, want %q", test.name, got, test.want)
		}
		if created := len(result.folders) == 1; created != (test.name == "missing folder") {
			t.Errorf("%s: folders = %v", test.name, result.folders)
		}
	}
}

func TestSharedData(t *testing.T) {
	place := testPlace(t)
	apps := filepath.Join(place.DataDir, "AppData")
	folders := []usedFolder{
		{path: filepath.Join(apps, "torrent", "downloads"), stack: "torrent"},
		{path: filepath.Join(place.DataDir, "Media"), stack: "films"},
		{path: place.DataDir, stack: "files"},
	}
	for _, test := range []struct {
		name  string
		mount string
		want  bool
	}{
		{"the same folder", "AppData/torrent/downloads:/x", true},
		{"a folder in it", "AppData/torrent/downloads/done:/x", true},
		{"the folder around it", "AppData/torrent:/x", true},
		{"only to read", "AppData/torrent/downloads:/x:ro", false},
		{"another folder of that app", "AppData/torrent/config:/x", false},
		{"an own folder", "AppData/torrent-2:/x", false},
		{"a folder meant for all", "Media:/x", false},
	} {
		source, target, _ := strings.Cut(test.mount, ":")
		target, mode, _ := strings.Cut(target, ":")
		content := service("volumes: [{type: bind, source: '" + filepath.Join(place.DataDir, filepath.FromSlash(source)) + "', target: " + target +
			", read_only: " + strconv.FormatBool(mode == "ro") + "}]")
		around := emptyServer(nil)
		around.folders = folders
		result, err := reviewCompose(content, place, around, WebPage{})
		if err != nil {
			t.Fatal(err)
		}
		shared := false
		for _, item := range result.access {
			if item.Kind == accessShared {
				shared = true
				if !item.Danger || item.By != "torrent" || item.ID == "" {
					t.Errorf("%s: %+v", test.name, item)
				}
			}
		}
		if shared != test.want {
			t.Errorf("%s: shared = %v", test.name, shared)
		}
	}
}

func TestUserOf(t *testing.T) {
	place := testPlace(t)
	tests := []struct {
		lines, want string
	}{
		{"restart: always", "1001 1002"},
		{"environment: {PUID: 33, PGID: 34}", "33 34"},
		{"user: '1005:1006'", "1005 1006"},
		{"user: '1005'", "1005 1002"},
		{"user: postgres", "1001 1002"},
		{"user: '0:0'", "0 0"},
	}
	for _, test := range tests {
		content := service(test.lines, "volumes: [{type: bind, source: '"+filepath.Join(place.DataDir, "new")+"', target: /x}]")
		result, err := reviewCompose(content, place, emptyServer(nil), WebPage{})
		if err != nil || len(result.folders) != 1 {
			t.Fatalf("%s: %v %+v", test.lines, err, result)
		}
		if got := strconv.Itoa(result.folders[0].userID) + " " + strconv.Itoa(result.folders[0].groupID); got != test.want {
			t.Errorf("%s: user %s, want %s", test.lines, got, test.want)
		}
	}
}

func TestLooksLikeFile(t *testing.T) {
	files := [][2]string{{"/a/traefik.toml", "/x/traefik.toml"}, {"/a/config.yml", "/x/config.yml"}, {"/a/acme.json", "/acme.json"}}
	folders := [][2]string{{"/a/.minetest", "/config/.minetest"}, {"/a/conf.d", "/x/conf.d"}, {"/a/node.js", "/app"}, {"/a/b", "/c"}, {"/a/v1.", "/v1."}, {"/a/linuxserver.something", "/x.something"}}
	for _, item := range files {
		if !looksLikeFile(item[0], item[1]) {
			t.Errorf("%v is taken for a folder", item)
		}
	}
	for _, item := range folders {
		if looksLikeFile(item[0], item[1]) {
			t.Errorf("%v is taken for a file", item)
		}
	}
}
