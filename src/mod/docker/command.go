package docker

/*
	command.go

	The one place that builds docker CLI calls. Where the CLI is and which
	environment it needs differs per platform (platform_darwin.go /
	platform_other.go): on Linux it is `docker` on PATH with ArozOS's own
	environment, on macOS the CLI and the engine socket may have to be looked up
	first.
*/

import (
	"bytes"
	"context"
	"errors"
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
	if d.composeBinary == "" {
		return dockerCommand(append([]string{"compose"}, args...)...)
	}
	cmd := exec.Command(d.composeBinary, args...)
	cmd.Env = dockerEnvironment()
	return cmd
}

// runCompose runs a compose call and returns stdout
func (d *DockerManager) runCompose(args ...string) ([]byte, error) {
	return runCommand(d.composeCommand(args...))
}
