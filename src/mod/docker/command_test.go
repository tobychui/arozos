package docker

import (
	"context"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestComposeEnvironment(t *testing.T) {
	kept := []string{
		"PATH=/usr/bin", "HOME=/root", "Path=C:/Windows", "ProgramFiles(x86)=C:/x", "LC_ALL=C", "TZ=Asia/Taipei",
		"DOCKER_HOST=tcp://10.0.0.2:2375", "COMPOSE_PROFILES=a,b", "XDG_RUNTIME_DIR=/run/user/1000",
		"HTTP_PROXY=http://proxy:3128", "https_proxy=http://proxy:3128", "NO_PROXY=localhost,.lan",
	}
	secret := []string{
		"AWS_SECRET_ACCESS_KEY=x", "DB_PASS=x", "DOCKER_AUTH_CONFIG={}", "DOCKER_PASSWORD=x", "COMPOSE_DB_PASSWORD=x",
		"HTTP_PROXY=http://me:pass@proxy:3128", "https_proxy=me:pass@proxy:3128", "ALL_PROXY=me@proxy",
		"HTTPS_PROXY=http://me:p%zz@proxy", "PATH_TO_KEY=x", "=C:=C:/work", "INVOCATION_ID=1", "",
	}
	mixed := []string{}
	for i := 0; i < max(len(kept), len(secret)); i++ {
		if i < len(secret) {
			mixed = append(mixed, secret[i])
		}
		if i < len(kept) {
			mixed = append(mixed, kept[i])
		}
	}
	if got := composeEnvironment(mixed); !slices.Equal(got, kept) {
		t.Errorf("environment = %q\nwant %q", got, kept)
	}
	//nil would give a program the whole environment again
	if composeEnvironment(nil) == nil {
		t.Error("an empty environment became nil")
	}
}

// Every way to run compose keeps the secrets of ArozOS away from a stack
func TestComposeCallsHideTheEnvironment(t *testing.T) {
	t.Setenv("AROZ_TEST_SECRET", "hunter2")
	t.Setenv("DOCKER_CONTEXT", "elsewhere")
	for _, binary := range []string{"", "compose-program"} {
		dm := newFsManager(t.TempDir())
		dm.composeBinary = binary
		for name, cmd := range map[string]*exec.Cmd{
			"composeCommand":        dm.composeCommand("config"),
			"composeCommandContext": dm.composeCommandContext(context.Background(), "up", "-d"),
		} {
			env := strings.Join(cmd.Env, "\n")
			if cmd.Env == nil || strings.Contains(env, "hunter2") {
				t.Errorf("%s with %q passes the environment on", name, binary)
			}
			if !strings.Contains(env, "DOCKER_CONTEXT=elsewhere") || !strings.Contains(strings.ToUpper(env), "PATH=") {
				t.Errorf("%s with %q lost what docker needs: %q", name, binary, cmd.Env)
			}
		}
	}
}
