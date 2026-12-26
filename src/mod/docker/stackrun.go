package docker

/*
	stackrun.go

	Running compose stacks for a feature that installs them, such as the app
	store of Container Apps: the lines Docker prints are passed on while it
	works, and a call can be canceled.
*/

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

// cancelWait is how long a canceled call may take to end on its own
const cancelWait = 15 * time.Second

// ContainerUse is what a container takes up on this host, running or not
type ContainerUse struct {
	Name     string
	Project  string //Compose project, "" when it was started without compose
	Service  string
	State    string
	ExitCode int
	Restarts int
	Ports    []string //Ports of this host, like 8080/tcp
}

// containerUseFormat makes one JSON object per container
const containerUseFormat = `{"Name":{{json .Name}},"Labels":{{json .Config.Labels}},"State":{{json .State.Status}},` +
	`"ExitCode":{{json .State.ExitCode}},"Restarts":{{json .RestartCount}},"Ports":{{json .HostConfig.PortBindings}}}`

// ContainerUses returns every container with the ports it is set to publish. The
// list of `docker ps` leaves those of a stopped container out
func (d *DockerManager) ContainerUses() ([]ContainerUse, error) {
	out, err := runDocker("ps", "-a", "-q", "--no-trunc")
	if err != nil {
		return nil, err
	}
	ids := strings.Fields(string(out))
	if len(ids) == 0 {
		return []ContainerUse{}, nil
	}
	out, err = runDocker(append([]string{"container", "inspect", "--format", containerUseFormat}, ids...)...)
	results := parseContainerUses(out)
	if err != nil && len(results) == 0 {
		return nil, err
	}
	return results, nil //A container that is gone by now is no error
}

// parseContainerUses reads the output of containerUseFormat
func parseContainerUses(out []byte) []ContainerUse {
	results := []ContainerUse{}
	for _, line := range strings.Split(string(out), "\n") {
		item := struct {
			Name     string
			Labels   map[string]string
			State    string
			ExitCode int
			Restarts int
			Ports    map[string][]struct{ HostPort string }
		}{}
		if json.Unmarshal([]byte(line), &item) != nil || item.Name == "" {
			continue
		}
		use := ContainerUse{
			Name:     strings.TrimPrefix(item.Name, "/"),
			Project:  item.Labels["com.docker.compose.project"],
			Service:  item.Labels["com.docker.compose.service"],
			State:    item.State,
			ExitCode: item.ExitCode,
			Restarts: item.Restarts,
			Ports:    []string{},
		}
		for target, bindings := range item.Ports {
			_, protocol, found := strings.Cut(target, "/")
			if !found {
				protocol = "tcp"
			}
			for _, binding := range bindings {
				if binding.HostPort != "" {
					use.Ports = append(use.Ports, binding.HostPort+"/"+protocol)
				}
			}
		}
		results = append(results, use)
	}
	return results
}

// StackFolder is where the files of a stack are, "" for an invalid name
func (d *DockerManager) StackFolder(name string) string {
	if validateStackName(name) != nil {
		return ""
	}
	return d.stackDir(name)
}

// ResolveCompose returns a compose file as compose itself understands it, as
// JSON with every default, variable and reference filled in
func (d *DockerManager) ResolveCompose(name string, content string) ([]byte, error) {
	if err := d.requireCompose(); err != nil {
		return nil, err
	}
	if err := validateStackName(name); err != nil {
		return nil, err
	}
	//Through stdin, as a sandboxed CLI cannot read every folder
	cmd := d.composeCommand("-p", name, "--project-directory", d.stackDir(name), "-f", "-", "config", "--format", "json")
	cmd.Stdin = strings.NewReader(content)
	return runCommand(cmd)
}

// PullStack downloads the images of a stack
func (d *DockerManager) PullStack(ctx context.Context, name string, output func(line string)) error {
	return d.runStack(ctx, name, output, "pull")
}

// StartStack creates and starts the containers of a stack
func (d *DockerManager) StartStack(ctx context.Context, name string, output func(line string)) error {
	return d.runStack(ctx, name, output, "up", "-d")
}

// StopStack removes the containers of a stack, and its volumes if asked to
func (d *DockerManager) StopStack(ctx context.Context, name string, volumes bool, output func(line string)) error {
	args := []string{"down"}
	if volumes {
		args = append(args, "--volumes")
	}
	return d.runStack(ctx, name, output, args...)
}

// StackLogs returns the last lines the containers of a stack printed
func (d *DockerManager) StackLogs(name string, lines string) (string, error) {
	if err := d.requireStack(name); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	cmd := d.composeCommandContext(ctx, "-p", name, "-f", d.composeFilePath(name), "logs", "--no-color", "--tail", lines)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	return out.String(), err
}

// requireStack checks that a stack exists and compose is there to run it
func (d *DockerManager) requireStack(name string) error {
	if err := d.requireCompose(); err != nil {
		return err
	}
	if err := validateStackName(name); err != nil {
		return err
	}
	if _, err := os.Stat(d.composeFilePath(name)); err != nil {
		return errors.New("stack not found")
	}
	return nil
}

// runStack runs a compose call on a stack and passes on what it prints
func (d *DockerManager) runStack(ctx context.Context, name string, output func(line string), args ...string) error {
	if err := d.requireStack(name); err != nil {
		return err
	}
	cmd := d.composeCommandContext(ctx, append([]string{"-p", name, "-f", d.composeFilePath(name)}, args...)...)
	return streamCommand(cmd, output)
}

// composeCommandContext is composeCommand for a call that prints its progress as
// lines and can be canceled. The call is asked to end first: a killed CLI may
// leave its compose plugin working on its own
func (d *DockerManager) composeCommandContext(ctx context.Context, args ...string) *exec.Cmd {
	plain := d.composeCommand(args...)
	cmd := exec.CommandContext(ctx, plain.Path, plain.Args[1:]...)
	cmd.Env = plain.Env
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	cmd.Env = append(cmd.Env, "COMPOSE_PROGRESS=plain", "COMPOSE_ANSI=never", "NO_COLOR=1")
	cmd.Cancel = func() error {
		if err := cmd.Process.Signal(os.Interrupt); err != nil {
			return cmd.Process.Kill()
		}
		return nil
	}
	cmd.WaitDelay = cancelWait
	return cmd
}

// streamCommand runs cmd and hands every line it prints to output. The error of
// a failed call holds its last lines
func streamCommand(cmd *exec.Cmd, output func(line string)) error {
	reader, writer := io.Pipe()
	cmd.Stdout, cmd.Stderr = writer, writer
	last := []string{}
	done := make(chan bool)
	go func() {
		defer close(done)
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(make([]byte, 0, 4096), 1<<20)
		scanner.Split(splitProgress)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			if last = append(last, line); len(last) > 2 {
				last = last[1:]
			}
			if output != nil {
				output(line)
			}
		}
		io.Copy(io.Discard, reader) //After a line that is too long
	}()
	err := cmd.Run()
	writer.Close()
	<-done
	if err == nil || errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	if len(last) == 0 {
		return err
	}
	return errors.New(strings.Join(last, "\n"))
}

// splitProgress splits at line feeds and at the carriage returns of a progress
// that is drawn over
func splitProgress(data []byte, atEOF bool) (int, []byte, error) {
	if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
		return i + 1, data[:i], nil
	}
	if atEOF && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

// VolumeNames returns the names of all Docker volumes
func (d *DockerManager) VolumeNames() ([]string, error) {
	out, err := runDocker("volume", "ls", "--quiet")
	if err != nil {
		return nil, err
	}
	return strings.Fields(string(out)), nil
}

// StackNames returns the names of all stacks. ListStacks also asks Docker for
// the state of every one
func (d *DockerManager) StackNames() ([]string, error) {
	entries, err := os.ReadDir(d.Options.StackBaseDir)
	if os.IsNotExist(err) {
		return []string{}, nil
	}
	names := []string{}
	for _, entry := range entries {
		if _, err := os.Stat(d.composeFilePath(entry.Name())); err == nil && validateStackName(entry.Name()) == nil {
			names = append(names, entry.Name())
		}
	}
	return names, err
}
