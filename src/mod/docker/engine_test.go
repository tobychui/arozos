package docker

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakeMac is a Mac in a temp folder
type fakeMac struct {
	t    *testing.T
	env  map[string]string
	live map[string]bool //Sockets that answer
	host desktopHost
}

func newFakeMac(t *testing.T) *fakeMac {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs unix paths and file modes")
	}
	m := &fakeMac{t: t, env: map[string]string{}, live: map[string]bool{}}
	root := t.TempDir()
	m.host = desktopHost{
		root:    root,
		home:    filepath.Join(root, "Users", "me"),
		getenv:  func(key string) string { return m.env[key] },
		answers: func(sock string) bool { return m.live[resolveLinks(sock)] },
	}
	m.env["PATH"] = m.launchdPath()
	return m
}

// launchdPath is the PATH of a program started by launchd, in the folders of
// this Mac: the real ones may hold a docker, like on a Linux test machine
func (m *fakeMac) launchdPath() string {
	return filepath.Join(m.host.root, "usr", "bin") + string(filepath.ListSeparator) + filepath.Join(m.host.root, "bin")
}

// write creates a file below the root of the Mac and returns its path
func (m *fakeMac) write(mode os.FileMode, content string, parts ...string) string {
	m.t.Helper()
	path := filepath.Join(append([]string{m.host.root}, parts...)...)
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		m.t.Fatalf("create folder: %v", err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		m.t.Fatalf("write %s: %v", path, err)
	}
	return path
}

// listen adds a socket that answers
func (m *fakeMac) listen(parts ...string) string {
	path := m.write(0600, "", parts...)
	m.live[resolveLinks(path)] = true
	return path
}

// link points /var/run/docker.sock at another socket
func (m *fakeMac) link(target string) {
	m.t.Helper()
	path := m.host.defaultSocket()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		m.t.Fatalf("create folder: %v", err)
	}
	if err := os.Symlink(target, path); err != nil {
		m.t.Fatalf("link the default socket: %v", err)
	}
}

func (m *fakeMac) useContext(name string) {
	m.write(0600, `{"currentContext":"`+name+`"}`, "Users", "me", ".docker", "config.json")
}

// TestFindDockerCLI checks that the CLI is found with the PATH launchd gives
func TestFindDockerCLI(t *testing.T) {
	places := map[string][]string{
		"homebrew on apple silicon": {"opt", "homebrew", "bin", "docker"},
		"usr local":                 {"usr", "local", "bin", "docker"},
		"docker desktop user links": {"Users", "me", ".docker", "bin", "docker"},
		"docker desktop bundle":     {"Applications", "Docker.app", "Contents", "Resources", "bin", "docker"},
		"orbstack bundle":           {"Applications", "OrbStack.app", "Contents", "MacOS", "xbin", "docker"},
	}
	for name, parts := range places {
		t.Run(name, func(t *testing.T) {
			m := newFakeMac(t)
			want := m.write(0755, "", parts...)
			if got := m.host.find("docker"); got != want {
				t.Errorf("find() = %q, want %q", got, want)
			}
		})
	}
	t.Run("PATH wins", func(t *testing.T) {
		m := newFakeMac(t)
		m.write(0755, "", "opt", "homebrew", "bin", "docker")
		want := m.write(0755, "", "custom", "docker")
		m.env["PATH"] = filepath.Dir(want)
		if got := m.host.find("docker"); got != want {
			t.Errorf("find() = %q, want %q", got, want)
		}
	})
	t.Run("not executable", func(t *testing.T) {
		m := newFakeMac(t)
		m.write(0644, "", "opt", "homebrew", "bin", "docker")
		if got := m.host.find("docker"); got != "" {
			t.Errorf("find() = %q, want nothing", got)
		}
	})
	t.Run("root ignores the home folder", func(t *testing.T) {
		m := newFakeMac(t)
		m.host.asRoot = true
		m.write(0755, "", "Users", "me", ".docker", "bin", "docker")
		if got := m.host.find("docker"); got != "" {
			t.Errorf("find() = %q, want nothing", got)
		}
	})
}

func TestFindCompose(t *testing.T) {
	m := newFakeMac(t)
	if got := m.host.findCompose(); got != "" {
		t.Errorf("findCompose() = %q on an empty Mac", got)
	}
	want := m.write(0755, "", "opt", "homebrew", "lib", "docker", "cli-plugins", "docker-compose")
	if got := m.host.findCompose(); got != want {
		t.Errorf("findCompose() = %q, want %q", got, want)
	}
}

func TestDockerHost(t *testing.T) {
	colima := []string{"Users", "me", ".colima", "default", "docker.sock"}
	tests := []struct {
		name  string
		setup func(m *fakeMac) (wantSocket string)
	}{
		{"nothing runs", func(m *fakeMac) string { return "" }},
		{"docker desktop", func(m *fakeMac) string { return m.listen("Users", "me", ".docker", "run", "docker.sock") }},
		{"orbstack", func(m *fakeMac) string { return m.listen("Users", "me", ".orbstack", "run", "docker.sock") }},
		{"colima", func(m *fakeMac) string { return m.listen(colima...) }},
		{"colima profile", func(m *fakeMac) string { return m.listen("Users", "me", ".colima", "work", "docker.sock") }},
		{"colima in the XDG folder", func(m *fakeMac) string {
			return m.listen("Users", "me", ".config", "colima", "default", "docker.sock")
		}},
		{"rancher desktop", func(m *fakeMac) string { return m.listen("Users", "me", ".rd", "docker.sock") }},
		{"socket left by a crash", func(m *fakeMac) string {
			m.write(0600, "", "Users", "me", ".docker", "run", "docker.sock")
			return m.listen(colima...)
		}},
		{"default socket works", func(m *fakeMac) string {
			m.link(m.listen(colima...))
			return ""
		}},
		{"DOCKER_HOST is kept", func(m *fakeMac) string {
			m.listen(colima...)
			m.env["DOCKER_HOST"] = "tcp://nas:2375"
			return ""
		}},
		{"DOCKER_CONTEXT is kept", func(m *fakeMac) string {
			m.listen(colima...)
			m.env["DOCKER_CONTEXT"] = "work"
			return ""
		}},
		{"current context is kept", func(m *fakeMac) string {
			m.useContext("orbstack")
			m.listen(colima...)
			return ""
		}},
		{"default context picks an engine", func(m *fakeMac) string {
			m.useContext("default")
			return m.listen(colima...)
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := newFakeMac(t)
			want := tt.setup(m)
			if want != "" {
				want = "unix://" + want
			}
			if got := m.host.dockerHost(); got != want {
				t.Errorf("dockerHost() = %q, want %q", got, want)
			}
		})
	}
}

func TestEnvironment(t *testing.T) {
	last := func(env []string, key string) (string, int) {
		value, count := "", 0
		for _, entry := range env {
			if v, ok := strings.CutPrefix(entry, key+"="); ok {
				value, count = v, count+1
			}
		}
		return value, count
	}
	m := newFakeMac(t)
	sock := m.listen("Users", "me", ".colima", "default", "docker.sock")
	launchdPath := m.launchdPath()
	environ := []string{"PATH=" + launchdPath, "LANG=C"}
	env := m.host.environment(environ)

	path, _ := last(env, "PATH")
	dirs := filepath.SplitList(path)
	if len(dirs) < 3 || !strings.HasPrefix(path, launchdPath) || !slices.Contains(dirs, filepath.Join(m.host.root, "opt", "homebrew", "bin")) {
		t.Errorf("PATH = %q, want the old one followed by the known folders", path)
	}
	if home, _ := last(env, "HOME"); home != m.host.home {
		t.Errorf("HOME = %q, want %q", home, m.host.home)
	}
	if host, _ := last(env, "DOCKER_HOST"); host != "unix://"+sock {
		t.Errorf("DOCKER_HOST = %q, want the socket", host)
	}
	if lang, _ := last(env, "LANG"); lang != "C" {
		t.Error("the other variables are gone")
	}
	if !reflect.DeepEqual(environ, []string{"PATH=" + launchdPath, "LANG=C"}) {
		t.Error("environment() changed its argument")
	}

	m.env["HOME"] = "/somewhere"
	if _, count := last(m.host.environment([]string{"HOME=/somewhere"}), "HOME"); count != 1 {
		t.Error("a HOME that is set must be kept")
	}
}

func TestCurrentEngine(t *testing.T) {
	desktop := desktopEngine{ID: engineDockerDesktop}
	orb := desktopEngine{ID: engineOrbStack}
	colima := func(profile string) desktopEngine { return desktopEngine{ID: engineColima, Profile: profile} }
	installAll := func(m *fakeMac) {
		m.write(0644, "", "Applications", "Docker.app", "Contents", "Info.plist")
		m.write(0644, "", "Applications", "OrbStack.app", "Contents", "Info.plist")
		m.write(0755, "", "opt", "homebrew", "bin", "colima")
	}
	tests := []struct {
		name    string
		setup   func(m *fakeMac)
		want    desktopEngine
		wantErr string
	}{
		{"nothing installed", func(m *fakeMac) {}, desktopEngine{}, "no Docker engine"},
		{"installed but stopped", installAll, desktop, ""},
		{"only colima installed", func(m *fakeMac) { m.write(0755, "", "opt", "homebrew", "bin", "colima") }, colima("default"), ""},
		{"app in the home folder", func(m *fakeMac) {
			m.write(0644, "", "Users", "me", "Applications", "OrbStack.app", "Contents", "Info.plist")
		}, orb, ""},
		{"the running one wins", func(m *fakeMac) {
			installAll(m)
			m.listen("Users", "me", ".orbstack", "run", "docker.sock")
		}, orb, ""},
		{"the context wins", func(m *fakeMac) {
			installAll(m)
			m.useContext("colima-work")
			m.listen("Users", "me", ".orbstack", "run", "docker.sock")
		}, colima("work"), ""},
		{"docker desktop context", func(m *fakeMac) { m.useContext("desktop-linux") }, desktop, ""},
		{"default colima context", func(m *fakeMac) { m.useContext("colima") }, colima("default"), ""},
		{"custom context", func(m *fakeMac) { m.useContext("nas") }, desktopEngine{}, "\"nas\""},
		{"link of a running engine", func(m *fakeMac) {
			installAll(m)
			m.link(m.listen("Users", "me", ".colima", "default", "docker.sock"))
		}, colima("default"), ""},
		{"link of a stopped engine", func(m *fakeMac) {
			installAll(m)
			m.link(filepath.Join(m.host.home, ".orbstack", "run", "docker.sock"))
		}, orb, ""},
		{"unknown app behind the default socket", func(m *fakeMac) { m.listen("var", "run", "docker.sock") }, desktopEngine{}, "does not know"},
		{"rancher desktop cannot be controlled", func(m *fakeMac) { m.listen("Users", "me", ".rd", "docker.sock") }, desktopEngine{}, "cannot control"},
		{"DOCKER_HOST of a known engine", func(m *fakeMac) {
			m.env["DOCKER_HOST"] = "unix://" + m.listen("Users", "me", ".colima", "work", "docker.sock")
		}, colima("work"), ""},
		{"DOCKER_HOST elsewhere", func(m *fakeMac) {
			installAll(m)
			m.env["DOCKER_HOST"] = "tcp://nas:2375"
		}, desktopEngine{}, "tcp://nas:2375"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := newFakeMac(t)
			tt.setup(m)
			got, err := m.host.currentEngine()
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("currentEngine() = %+v, %v, want an error with %q", got, err, tt.wantErr)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Errorf("currentEngine() = %+v, %v, want %+v", got, err, tt.want)
			}
		})
	}
}

func TestEngineCommand(t *testing.T) {
	tests := []struct {
		engine desktopEngine
		action string
		want   string
	}{
		{desktopEngine{ID: engineDockerDesktop}, "start", "docker desktop start"},
		{desktopEngine{ID: engineDockerDesktop}, "restart", "docker desktop restart"},
		{desktopEngine{ID: engineOrbStack}, "stop", "orb stop"},
		{desktopEngine{ID: engineOrbStack}, "restart", "orb restart docker"},
		{desktopEngine{ID: engineColima, Profile: "default"}, "start", "colima start --profile default"},
		{desktopEngine{ID: engineColima, Profile: "work"}, "stop", "colima stop --profile work"},
		{desktopEngine{ID: engineColima, Profile: "default"}, "enable", ""},
		{desktopEngine{ID: "other"}, "start", ""},
	}
	for _, tt := range tests {
		program, args, err := tt.engine.command(tt.action)
		if tt.want == "" {
			if err == nil {
				t.Errorf("%s %s: want an error", tt.action, tt.engine.ID)
			}
			continue
		}
		if got := strings.Join(append([]string{program}, args...), " "); err != nil || got != tt.want {
			t.Errorf("%s %s = %q, %v, want %q", tt.action, tt.engine.ID, got, err, tt.want)
		}
	}
}

func TestEngineName(t *testing.T) {
	for engine, want := range map[desktopEngine]string{
		{ID: engineDockerDesktop}:              "Docker Desktop",
		{ID: engineOrbStack}:                   "OrbStack",
		{ID: engineColima, Profile: "default"}: "Colima",
		{ID: engineColima, Profile: "k3s"}:     "Colima (k3s)",
		{ID: "something-else", Profile: "p"}:   "something-else",
	} {
		if got := engine.Name(); got != want {
			t.Errorf("%+v.Name() = %q, want %q", engine, got, want)
		}
	}
}

func TestDesktopDaemonConfig(t *testing.T) {
	m := newFakeMac(t)
	for engine, want := range map[desktopEngine]string{
		{ID: engineDockerDesktop}:           filepath.Join(".docker", "daemon.json"),
		{}:                                  filepath.Join(".docker", "daemon.json"),
		{ID: engineOrbStack}:                filepath.Join(".orbstack", "config", "docker.json"),
		{ID: engineColima, Profile: "work"}: filepath.Join(".colima", "work", "colima.yaml"),
	} {
		if got := m.host.daemonConfig(engine); got != filepath.Join(m.host.home, want) {
			t.Errorf("daemonConfig(%+v) = %q, want %q in the home folder", engine, got, want)
		}
	}
}

func TestColimaHome(t *testing.T) {
	m := newFakeMac(t)
	if got, want := m.host.colimaHome(), filepath.Join(m.host.home, ".colima"); got != want {
		t.Errorf("without a folder: %q, want %q", got, want)
	}
	m.env["XDG_CONFIG_HOME"] = "/xdg"
	if got := m.host.colimaHome(); got != filepath.Join("/xdg", "colima") {
		t.Errorf("with XDG_CONFIG_HOME: %q", got)
	}
	m.env["COLIMA_HOME"] = "/colima"
	if got := m.host.colimaHome(); got != "/colima" {
		t.Errorf("with COLIMA_HOME: %q", got)
	}
}

// TestHostHomeDirWithoutHome covers ArozOS started as a system service
func TestHostHomeDirWithoutHome(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("USERPROFILE is always set")
	}
	t.Setenv("HOME", "")
	home, err := hostHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		t.Errorf("hostHomeDir() = %q, %v, want the home folder of the account", home, err)
	}
}

func TestWaitForEngine(t *testing.T) {
	asked := 0
	waits := []time.Duration{}
	waitForEngine(func() bool {
		asked++
		return asked > 6
	}, func(d time.Duration) { waits = append(waits, d) })
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second, time.Minute, time.Minute}
	if !reflect.DeepEqual(waits, want) {
		t.Errorf("waited %v, want %v", waits, want)
	}
}
