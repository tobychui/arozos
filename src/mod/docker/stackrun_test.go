package docker

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

// TestMain lets the test program stand in for a program that prints progress
func TestMain(m *testing.M) {
	switch os.Getenv("STACKRUN_TEST") {
	case "":
		os.Exit(m.Run())
	case "fine":
		fmt.Print("app Pulling\r\n 10%\r 50%\r100%\n\n")
		fmt.Fprint(os.Stderr, "app Pulled")
	case "fails":
		fmt.Print("one\ntwo\nthree\n")
		fmt.Fprint(os.Stderr, "no such image\n")
		os.Exit(18)
	case "silent":
		os.Exit(3)
	case "long":
		fmt.Print("before\n" + strings.Repeat("x", 3<<20) + "\nafter\n")
	case "hangs":
		fmt.Print("started\n")
		time.Sleep(time.Minute)
	}
	os.Exit(0)
}

func testProgram(ctx context.Context, mode string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, os.Args[0])
	cmd.Env = append(os.Environ(), "STACKRUN_TEST="+mode)
	return cmd
}

func TestStreamCommand(t *testing.T) {
	tests := []struct {
		mode  string
		lines []string
		err   string
	}{
		{"fine", []string{"10%", "100%", "50%", "app Pulled", "app Pulling"}, ""},
		{"fails", []string{"no such image", "one", "three", "two"}, "no such image"},
		{"silent", []string{}, "exit status 3"},
	}
	for _, test := range tests {
		lines := []string{}
		err := streamCommand(testProgram(context.Background(), test.mode), func(line string) { lines = append(lines, line) })
		sort.Strings(lines) //The two outputs may mix in any order
		if !reflect.DeepEqual(lines, test.lines) {
			t.Errorf("%s: lines = %q", test.mode, lines)
		}
		if (err == nil) != (test.err == "") || (err != nil && !strings.Contains(err.Error(), test.err)) {
			t.Errorf("%s: err = %v", test.mode, err)
		}
	}
	//A line without an end must not block the program
	if err := streamCommand(testProgram(context.Background(), "long"), nil); err != nil {
		t.Errorf("long line: %v", err)
	}
}

func TestStreamCommandCanBeCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := time.Now()
	err := streamCommand(testProgram(ctx, "hangs"), func(string) { cancel() })
	if err == nil || time.Since(started) > 20*time.Second {
		t.Errorf("err = %v after %v", err, time.Since(started))
	}
}

func TestParseContainerUses(t *testing.T) {
	out := `{"Name":"/web-1","Labels":{"com.docker.compose.project":"web","com.docker.compose.service":"app"},"State":"exited","ExitCode":2,"Restarts":4,"Ports":{"80/tcp":[{"HostIp":"","HostPort":"8080"}],"53/udp":[{"HostIp":"0.0.0.0","HostPort":"53"},{"HostIp":"::","HostPort":"53"}]}}
{"Name":"/plain","Labels":null,"State":"running","ExitCode":0,"Restarts":0,"Ports":null}
{"Name":"/random","Labels":{},"State":"running","ExitCode":0,"Restarts":0,"Ports":{"80/tcp":[{"HostIp":"","HostPort":""}]}}
not json
`
	uses := parseContainerUses([]byte(out))
	if len(uses) != 3 {
		t.Fatalf("uses = %+v", uses)
	}
	sort.Strings(uses[0].Ports)
	want := ContainerUse{Name: "web-1", Project: "web", Service: "app", State: "exited", ExitCode: 2, Restarts: 4, Ports: []string{"53/udp", "53/udp", "8080/tcp"}}
	if !reflect.DeepEqual(uses[0], want) {
		t.Errorf("use = %+v", uses[0])
	}
	if uses[1].Name != "plain" || uses[1].Project != "" || len(uses[1].Ports) != 0 || len(uses[2].Ports) != 0 {
		t.Errorf("uses = %+v", uses[1:])
	}
}

func TestStackCallsCheckTheName(t *testing.T) {
	dm := newFsManager(t.TempDir())
	if dm.StackFolder("../x") != "" || dm.StackFolder("web") != filepath.Join(dm.Options.StackBaseDir, "web") {
		t.Errorf("StackFolder = %q, %q", dm.StackFolder("../x"), dm.StackFolder("web"))
	}
	if err := dm.PullStack(context.Background(), "web", nil); err == nil {
		t.Errorf("ran without compose")
	}
	dm.composeAvailable = true
	for _, name := range []string{"", "../x", "missing"} {
		if dm.PullStack(context.Background(), name, nil) == nil || dm.StartStack(context.Background(), name, nil) == nil ||
			dm.StopStack(context.Background(), name, true, nil) == nil {
			t.Errorf("a stack named %q was run", name)
		}
		if _, err := dm.StackLogs(name, "5"); err == nil {
			t.Errorf("read the log of %q", name)
		}
	}
	if _, err := dm.ResolveCompose("../x", "services: {}"); err == nil {
		t.Errorf("a path was accepted as a name")
	}
}

func TestComposeCommandContext(t *testing.T) {
	dm := newFsManager(t.TempDir())
	dm.composeBinary = "compose-program"
	cmd := dm.composeCommandContext(context.Background(), "-p", "web", "up")
	if strings.Join(cmd.Args[1:], " ") != "-p web up" || !strings.Contains(strings.Join(cmd.Env, " "), "COMPOSE_PROGRESS=plain") {
		t.Errorf("args = %q", cmd.Args)
	}
	dm.composeBinary = ""
	if cmd = dm.composeCommandContext(context.Background(), "ps"); strings.Join(cmd.Args[1:], " ") != "compose ps" {
		t.Errorf("args = %q", cmd.Args)
	}
}

func TestStackNamesAndDelete(t *testing.T) {
	dm := newFsManager(filepath.Join(t.TempDir(), "stacks"))
	if names, err := dm.StackNames(); err != nil || len(names) != 0 {
		t.Errorf("names without a folder = %v, %v", names, err)
	}
	for _, name := range []string{"web", "with space", "empty"} {
		os.MkdirAll(filepath.Join(dm.Options.StackBaseDir, name), 0755)
		if name != "empty" {
			os.WriteFile(filepath.Join(dm.Options.StackBaseDir, name, composeFileName), []byte("services: {}"), 0644)
		}
	}
	if names, err := dm.StackNames(); err != nil || strings.Join(names, ",") != "web" {
		t.Errorf("names = %v, %v", names, err)
	}
	deleted := ""
	dm.Options.StackDeleted = func(name string) { deleted = name }
	if err := dm.DeleteStack("web"); err != nil || deleted != "web" {
		t.Errorf("deleted %q, %v", deleted, err)
	}
}
