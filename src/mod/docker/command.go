package docker

/*
	command.go

	The one place that builds docker CLI calls. Where the CLI is and which
	environment it needs differs per platform (platform_darwin.go /
	platform_other.go): on Linux it is `docker` on PATH with ArozOS's own
	environment, on macOS the CLI and the engine socket may have to be looked up
	first. Compose only gets a part of that environment, see composeEnvironment.
*/

import (
	"bytes"
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
)

// statusTimeout caps the calls behind a status page. An engine that is still
// starting may accept the connection and not answer.
const statusTimeout = 15 * time.Second

// dockerCommand prepares a docker CLI call
func dockerCommand(args ...string) *exec.Cmd {
	return dockerCommandContext(context.Background(), args...)
}

// dockerCommandContext is dockerCommand with a context that kills the call
func dockerCommandContext(ctx context.Context, args ...string) *exec.Cmd {
	cli, err := lookupDockerCLI()
	if err != nil {
		cli = "docker" //Running it reports the missing file
	}
	cmd := exec.CommandContext(ctx, cli, args...)
	cmd.Env = dockerEnvironment()
	return cmd
}

// runDocker runs the docker CLI with the given args and returns stdout. On a
// non-zero exit the trimmed stderr (or the raw exec error if stderr was empty)
// is returned as the error so callers can surface a meaningful message.
func runDocker(args ...string) ([]byte, error) {
	return runCommand(dockerCommand(args...))
}

// runDockerTimeout is runDocker that gives up after timeout, 0 meaning never
func runDockerTimeout(timeout time.Duration, args ...string) ([]byte, error) {
	if timeout <= 0 {
		return runDocker(args...)
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := dockerCommandContext(ctx, args...)
	cmd.WaitDelay = time.Second //A plugin may outlive the killed CLI and hold its output
	out, err := runCommand(cmd)
	if ctx.Err() != nil {
		return out, errors.New("the docker engine did not answer in time")
	}
	return out, err
}

// runCommand runs cmd and returns stdout, with stderr as the error text. A
// program that succeeded but left a child holding its output, like the virtual
// machine of an engine, is no error (only with cmd.WaitDelay set).
func runCommand(cmd *exec.Cmd) ([]byte, error) {
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil && !errors.Is(err, exec.ErrWaitDelay) {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return stdout.Bytes(), errors.New(msg)
	}
	return stdout.Bytes(), nil
}

// composeCommand prepares a compose call: `docker compose`, or the compose v2
// binary itself when the docker CLI does not find it as a plugin
func (d *DockerManager) composeCommand(args ...string) *exec.Cmd {
	var cmd *exec.Cmd
	if d.composeBinary == "" {
		cmd = dockerCommand(append([]string{"compose"}, args...)...)
	} else {
		cmd = exec.Command(d.composeBinary, args...)
		cmd.Env = dockerEnvironment()
	}
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	cmd.Env = composeEnvironment(cmd.Env)
	return cmd
}

// composeVariables are the variables compose and the docker CLI need to find
// their settings, their plugins and the engine
var composeVariables = nameSet(`
	PATH HOME USER LOGNAME SHELL TMPDIR LANG LANGUAGE TZ
	XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME
	SSH_AUTH_SOCK DBUS_SESSION_BUS_ADDRESS GNUPGHOME PASSWORD_STORE_DIR SSL_CERT_FILE SSL_CERT_DIR
	SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PATHEXT TEMP TMP USERNAME USERDOMAIN USERPROFILE HOMEDRIVE HOMEPATH
	APPDATA LOCALAPPDATA PROGRAMDATA ALLUSERSPROFILE PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432
	DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_CERT_PATH DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_API_VERSION
	DOCKER_DEFAULT_PLATFORM DOCKER_BUILDKIT DOCKER_CONTENT_TRUST DOCKER_CONTENT_TRUST_SERVER
	BUILDKIT_HOST BUILDKIT_PROGRESS BUILDX_BUILDER BUILDX_CONFIG
	COMPOSE_ANSI COMPOSE_BAKE COMPOSE_COMPATIBILITY COMPOSE_CONVERT_WINDOWS_PATHS COMPOSE_DISABLE_ENV_FILE
	COMPOSE_ENV_FILES COMPOSE_EXPERIMENTAL COMPOSE_HTTP_TIMEOUT COMPOSE_IGNORE_ORPHANS COMPOSE_MENU
	COMPOSE_PARALLEL_LIMIT COMPOSE_PATH_SEPARATOR COMPOSE_PROFILES COMPOSE_PROGRESS COMPOSE_REMOVE_ORPHANS
	COMPOSE_STATUS_STDOUT`)

// proxyVariables may have a password in them
var proxyVariables = nameSet(`HTTP_PROXY HTTPS_PROXY ALL_PROXY FTP_PROXY NO_PROXY`)

// composeEnvironment picks what compose may know of the environment of ArozOS.
// A compose file can put every variable compose sees into a container, with
// ${NAME} or a setting without a value, and the file may come from an app store
// or a website. So secrets ArozOS was started with stay out: only known names
// pass, and a proxy only without a password. A stack that needs a value of its
// own has it in the .env file next to its compose file
func composeEnvironment(environ []string) []string {
	env := make([]string, 0, len(environ))
	for _, entry := range environ {
		name, value, _ := strings.Cut(entry, "=")
		name = strings.ToUpper(name) //Windows does not tell them apart, and http_proxy is used in both forms
		switch {
		case composeVariables[name], strings.HasPrefix(name, "LC_"):
			env = append(env, entry)
		case proxyVariables[name] && !holdsLogin(value):
			env = append(env, entry)
		}
	}
	return env
}

// holdsLogin reports whether the address of a proxy has a user or password in
// it. One that cannot be read counts as if it had
func holdsLogin(address string) bool {
	if !strings.Contains(address, "@") {
		return false
	}
	parsed, err := url.Parse(address)
	return err != nil || parsed.User != nil || parsed.Host == ""
}

func nameSet(names string) map[string]bool {
	set := map[string]bool{}
	for _, name := range strings.Fields(names) {
		set[name] = true
	}
	return set
}

// runCompose runs a compose call and returns stdout
func (d *DockerManager) runCompose(args ...string) ([]byte, error) {
	return runCommand(d.composeCommand(args...))
}
