package qemu

/*
	forwards.go

	Port forwards of a running VM. QEMU's user-mode network takes new rules
	at run time through the monitor commands hostfwd_add and hostfwd_remove
	(human monitor commands, sent through QMP's human-monitor-command), so
	saving the settings applies only the difference and the VM keeps running.
*/

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

type fwdKey struct {
	proto, bind string
	host, guest int
}

func keyOf(f PortForward) fwdKey { return fwdKey{f.Proto, f.Bind, f.HostPort, f.GuestPort} }

// sameForwards compares the rules QEMU knows; names are labels only.
func sameForwards(a, b []PortForward) bool {
	if len(a) != len(b) {
		return false
	}
	set := map[fwdKey]int{}
	for _, f := range a {
		set[keyOf(f)]++
	}
	for _, f := range b {
		if set[keyOf(f)] == 0 {
			return false
		}
		set[keyOf(f)]--
	}
	return true
}

// diffForwards returns the rules to remove and to add to go from old to next.
func diffForwards(old, next []PortForward) (removed, added []PortForward) {
	inNext := map[fwdKey]bool{}
	for _, f := range next {
		inNext[keyOf(f)] = true
	}
	inOld := map[fwdKey]bool{}
	for _, f := range old {
		inOld[keyOf(f)] = true
		if !inNext[keyOf(f)] {
			removed = append(removed, f)
		}
	}
	for _, f := range next {
		if !inOld[keyOf(f)] {
			added = append(added, f)
		}
	}
	return removed, added
}

// hostfwdRule is the rule syntax of -netdev user,hostfwd= and hostfwd_add.
func hostfwdRule(f PortForward) string {
	return fmt.Sprintf("%s:%s:%d-:%d", f.Proto, f.Bind, f.HostPort, f.GuestPort)
}

// hostfwdSource is the part hostfwd_remove takes.
func hostfwdSource(f PortForward) string {
	return f.Proto + ":" + f.Bind + ":" + strconv.Itoa(f.HostPort)
}

func hmp(c *QMPClient, command string) (string, error) {
	ret, err := c.Execute("human-monitor-command", map[string]string{"command-line": command}, 5*time.Second)
	if err != nil {
		return "", err
	}
	var out string
	if err := json.Unmarshal(ret, &out); err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// applyForwards changes the forwards of a running VM from old to next. On a
// failure the steps already taken are undone.
func (m *Manager) applyForwards(e *vmEntry, old, next []PortForward) error {
	e.mu.Lock()
	c, active, starting, id := e.qmp, e.active(), e.state == StateStarting, e.id
	e.mu.Unlock()
	if starting {
		return errors.New("the VM is starting; change its port forwards in a moment")
	}
	if !active || c == nil {
		return nil
	}
	removed, added := diffForwards(old, next)
	h := m.Host()
	if h.Root && h.RunAs != "" {
		for _, f := range added {
			if f.HostPort < 1024 {
				return fmt.Errorf("host port %d is below 1024: QEMU no longer runs as root, so add this forward while the VM is powered off", f.HostPort)
			}
		}
	}
	var undo []string
	rollback := func() {
		for i := len(undo) - 1; i >= 0; i-- {
			hmp(c, undo[i])
		}
	}
	for _, f := range removed {
		out, err := hmp(c, "hostfwd_remove net0 "+hostfwdSource(f))
		if err != nil || !strings.Contains(out, "removed") {
			rollback()
			return fmt.Errorf("QEMU could not remove the forward of host port %d: %s", f.HostPort, firstNonEmpty(errText(err), out))
		}
		undo = append(undo, "hostfwd_add net0 "+hostfwdRule(f))
	}
	_, taken := m.othersUsage(id)
	if err := checkForwards(added, m.reservedPorts(), taken); err != nil {
		rollback()
		return err
	}
	for _, f := range added {
		out, err := hmp(c, "hostfwd_add net0 "+hostfwdRule(f))
		if err != nil || out != "" {
			rollback()
			return fmt.Errorf("QEMU could not forward host port %d: %s", f.HostPort, firstNonEmpty(errText(err), out))
		}
		undo = append(undo, "hostfwd_remove net0 "+hostfwdSource(f))
	}
	return nil
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return "unknown error"
}
