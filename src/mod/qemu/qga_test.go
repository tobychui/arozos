package qemu

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAgentShutdownAndInfo(t *testing.T) {
	env := newTestEnv(t)
	env.fake.agent = "ok"
	cfg, _ := env.m.Create(CreateRequest{Name: "Debian", OSType: "debian", DiskGiB: 1}, "admin")
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}

	// Details read the agent in the background.
	var d *VMDetails
	eventually(t, 5*time.Second, "agent info", func() bool {
		d, _ = env.m.Get(cfg.ID)
		return d.Agent != nil && d.Agent.Connected
	})
	if d.Agent.OS != "Debian GNU/Linux 13 (trixie)" || len(d.Agent.IPs) != 1 || d.Agent.IPs[0] != "10.0.2.15" {
		t.Errorf("agent info %+v (loopback and link-local must be left out)", d.Agent)
	}

	method, err := env.m.Shutdown(cfg.ID)
	if err != nil || method != ShutdownAgent {
		t.Fatalf("shutdown with an agent: %q %v", method, err)
	}
	env.waitState(t, cfg.ID, StateOff)
	if d, _ := env.m.Get(cfg.ID); d.Agent != nil {
		t.Errorf("a powered off VM has no agent info")
	}
}

func TestAgentFallbacks(t *testing.T) {
	for _, mode := range []string{"refuse", "silent"} {
		t.Run(mode, func(t *testing.T) {
			env := newTestEnv(t)
			env.fake.agent = mode
			cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "linux", DiskGiB: 1}, "admin")
			if err := env.m.Start(cfg.ID, false); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			method, err := env.m.Shutdown(cfg.ID)
			if err != nil || method != ShutdownACPI {
				t.Fatalf("an agent that %ss must fall back to the power button: %q %v", mode, method, err)
			}
			if time.Since(start) > 4*time.Second {
				t.Errorf("the fallback took %v", time.Since(start))
			}
			env.waitState(t, cfg.ID, StateOff)
		})
	}
}

func TestDialQGAWithoutAgent(t *testing.T) {
	if _, err := dialQGA(filepath.Join(t.TempDir(), "none.sock"), 200*time.Millisecond); err == nil {
		t.Errorf("a missing socket must fail")
	}
}

func TestClip(t *testing.T) {
	if got := clip("Deb\x00ian\n 13 "+strings.Repeat("x", 200), 20); strings.ContainsAny(got, "\x00\n") || len([]rune(got)) != 20 {
		t.Errorf("clip = %q", got)
	}
}
