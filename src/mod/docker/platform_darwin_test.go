//go:build darwin

package docker

import (
	"encoding/binary"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeHost runs the test on a Mac in a temp folder. The folder is short: the
// path of a unix socket has to fit in 104 bytes.
func fakeHost(t *testing.T) (root string, home string) {
	t.Helper()
	root, err := os.MkdirTemp("/tmp", "ao")
	if err != nil {
		t.Fatalf("create folder: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	home = filepath.Join(root, "me")
	old := hostRoot
	hostRoot = root
	t.Cleanup(func() { hostRoot = old })
	t.Setenv("HOME", home)
	t.Setenv("PATH", "/usr/bin:/bin")
	for _, name := range []string{"DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "COLIMA_HOME", "COLIMA_PROFILE", "XDG_CONFIG_HOME"} {
		t.Setenv(name, "")
	}
	return root, home
}

// withoutDocker hides the docker CLI and the engine apps from the test
func withoutDocker(t *testing.T) {
	t.Helper()
	fakeHost(t)
}

// script installs a shell script as a Homebrew program
func script(t *testing.T, root string, name string, body string) {
	t.Helper()
	writeScript(t, filepath.Join(root, "opt", "homebrew", "bin", name), body)
}

func writeScript(t *testing.T, path string, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatalf("create folder: %v", err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0755); err != nil {
		t.Fatalf("write script: %v", err)
	}
}

// colimaMac installs a docker CLI that works while the socket of Colima does,
// and a colima that opens and closes it
func colimaMac(t *testing.T) (listen func(), home string) {
	root, home := fakeHost(t)
	sock := filepath.Join(home, ".colima", "default", "docker.sock")
	script(t, root, "docker", `
[ "$1" = compose ] && { echo "unknown flag: --short" >&2; exit 125; }
[ "$DOCKER_HOST" = "unix://`+sock+`" ] || { echo "cannot connect" >&2; exit 1; }
[ "$1" = info ] && echo '"29.0.0"' && exit
echo '{"Server":{"Version":"29.0.0","Os":"linux","Arch":"arm64"}}'`)
	//start leaves a process behind that holds the output, like a virtual machine
	script(t, root, "colima", `echo "$@" >>"$HOME/colima.log"; [ "$1" = start ] && { sleep 3 & }; [ "$1" = restart ] && { echo "vm is broken" >&2; exit 1; }; exit 0`)
	if err := os.MkdirAll(filepath.Dir(sock), 0755); err != nil {
		t.Fatalf("create folder: %v", err)
	}
	return func() {
		l, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		t.Cleanup(func() { l.Close() })
	}, home
}

func TestManagerWithRunningEngine(t *testing.T) {
	listen, _ := colimaMac(t)
	listen()
	dm, err := NewDockerManager(Options{StackBaseDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewDockerManager() = %v", err)
	}
	status := dm.GetEngineStatus()
	if !dm.EngineRunning() || !status.Available || status.ServerVersion != "29.0.0" || status.Arch != "arm64" {
		t.Errorf("GetEngineStatus() = %+v, want the running engine", status)
	}
	if status.ComposeAvailable {
		t.Error("compose reported without being installed")
	}
}

// TestManagerBeforeEngine starts ArozOS first and the engine later
func TestManagerBeforeEngine(t *testing.T) {
	listen, _ := colimaMac(t)
	dm, err := NewDockerManager(Options{StackBaseDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewDockerManager() = %v, want a manager that can start Colima", err)
	}
	if dm.EngineRunning() || dm.GetEngineStatus().Available {
		t.Error("the stopped engine is reported as running")
	}
	listen()
	if !dm.engineAnswers() {
		t.Error("the engine is running now but not found")
	}
}

func TestManagerWithoutEngineApp(t *testing.T) {
	root, _ := fakeHost(t)
	script(t, root, "docker", `echo "cannot connect" >&2; exit 1`)
	if _, err := NewDockerManager(Options{}); !errors.Is(err, ErrDaemonUnreachable) {
		t.Errorf("NewDockerManager() = %v, want ErrDaemonUnreachable", err)
	}
}

// TestHomebrewCompose uses the compose the docker CLI does not find
func TestHomebrewCompose(t *testing.T) {
	root, _ := fakeHost(t)
	script(t, root, "docker", `echo "unknown flag: --short" >&2; exit 125`)
	writeScript(t, filepath.Join(root, "opt", "homebrew", "lib", "docker", "cli-plugins", "docker-compose"),
		`[ "$1" = version ] && echo 5.0.1 && exit; echo "$@"`)
	version, binary, err := detectCompose()
	if err != nil || version != "5.0.1" || binary == "" {
		t.Fatalf("detectCompose() = %q, %q, %v", version, binary, err)
	}
	dm := &DockerManager{composeAvailable: true, composeBinary: binary}
	if out, err := dm.runCompose("-p", "web", "ps"); err != nil || strings.TrimSpace(string(out)) != "-p web ps" {
		t.Errorf("runCompose() = %q, %v", out, err)
	}
}

// waitIdle waits for the action in the background
func waitIdle(t *testing.T) ServiceStatus {
	t.Helper()
	for i := 0; i < 200; i++ {
		if st := dockerServiceStatus(); st.Busy == "" {
			return st
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("the action did not finish")
	return ServiceStatus{}
}

func TestServiceControl(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root does not control the engine of a user")
	}
	old := engineOutputDelay
	engineOutputDelay = 100 * time.Millisecond
	t.Cleanup(func() { engineOutputDelay = old })
	listen, home := colimaMac(t)
	st := dockerServiceStatus()
	if !st.Available || st.Active || st.Manager != engineColima || st.Engine != "Colima" || st.Autostart {
		t.Errorf("stopped: %+v", st)
	}
	cfg := (&DockerManager{}).GetDaemonConfig()
	if cfg.RestartCommand != "colima restart --profile default" || cfg.Editable || filepath.Base(cfg.Path) != "colima.yaml" {
		t.Errorf("GetDaemonConfig() = %+v, want the read only file of Colima", cfg)
	}
	if err := dockerServiceAction("start"); err != nil {
		t.Fatalf("start: %v", err)
	}
	listen()
	if st := waitIdle(t); !st.Active || st.LastError != "" {
		t.Errorf("started: %+v", st)
	}
	if err := dockerServiceAction("restart"); err != nil {
		t.Fatalf("restart: %v", err)
	}
	if st := waitIdle(t); !strings.Contains(st.LastError, "vm is broken") {
		t.Errorf("LastError = %q, want what colima printed", st.LastError)
	}
	if err := dockerServiceAction("enable"); err == nil {
		t.Error("enable must be refused")
	}
	log, _ := os.ReadFile(filepath.Join(home, "colima.log"))
	if want := "start --profile default\nrestart --profile default\n"; string(log) != want {
		t.Errorf("colima was called with %q, want %q", log, want)
	}
}

func TestServiceWithoutEngine(t *testing.T) {
	fakeHost(t)
	if st := dockerServiceStatus(); st.Available || st.Message == "" {
		t.Errorf("status = %+v, want unavailable with a reason", st)
	}
	if err := dockerServiceAction("start"); err == nil {
		t.Error("start must fail without an engine")
	}
}

// TestDockerDesktopWithoutCLI opens the app when docker has no desktop command
func TestDockerDesktopWithoutCLI(t *testing.T) {
	root, home := fakeHost(t)
	app := filepath.Join(root, "Applications", "Docker.app")
	if err := os.MkdirAll(app, 0755); err != nil {
		t.Fatalf("create the app: %v", err)
	}
	writeScript(t, filepath.Join(root, "usr", "bin", "open"), `mkdir -p "$HOME"; echo "$@" >"$HOME/open.log"`)
	cause := errors.New("docker: unknown command: docker desktop")
	if err := desktopWithoutCLI(thisHost(), "start", cause); err != nil {
		t.Fatalf("start: %v", err)
	}
	if log, _ := os.ReadFile(filepath.Join(home, "open.log")); strings.TrimSpace(string(log)) != "-g "+app {
		t.Errorf("open was called with %q", log)
	}
	if err := desktopWithoutCLI(thisHost(), "stop", cause); err == nil || !strings.Contains(err.Error(), "update it") {
		t.Errorf("stop = %v, want the advice to update", err)
	}
}

func TestSocketAnswers(t *testing.T) {
	root, _ := fakeHost(t)
	path := filepath.Join(root, "s.sock")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	if !socketAnswers(path) {
		t.Error("a listening socket does not answer")
	}
	l.Close()
	if socketAnswers(path) {
		t.Error("a socket left behind answers")
	}
}

func TestParseLoadAvg(t *testing.T) {
	raw := make([]byte, 24)
	for i, v := range []uint32{2048, 1024, 4096} {
		binary.LittleEndian.PutUint32(raw[i*4:], v)
	}
	binary.LittleEndian.PutUint64(raw[16:], 2048)
	if a, b, c, ok := parseLoadAvg(raw); !ok || a != 1 || b != 0.5 || c != 2 {
		t.Errorf("parseLoadAvg() = %v %v %v %v", a, b, c, ok)
	}
	for _, bad := range [][]byte{nil, make([]byte, 12), make([]byte, 24)} {
		if _, _, _, ok := parseLoadAvg(bad); ok {
			t.Errorf("parseLoadAvg(%d bytes) accepted bad data", len(bad))
		}
	}
	if load, _, _, ok := hostLoadAvg(); !ok || load < 0 || load > 10000 {
		t.Errorf("hostLoadAvg() = %v, %v", load, ok)
	}
}
