package qemu

/*
	ports.go

	Port forward checks before a VM starts: a host port must not be one of
	ArozOS's own, another VM's, or one anything else already listens on.
*/

import (
	"fmt"
	"net"
	"strconv"
)

type portUser struct {
	proto string
	port  int
}

// checkForwards returns an error naming the first forward that cannot be used.
// reserved are ArozOS's own ports; taken maps ports of other running VMs to their names.
func checkForwards(fwds []PortForward, reserved []int, taken map[portUser]string) error {
	for _, f := range fwds {
		for _, r := range reserved {
			if f.HostPort == r {
				return fmt.Errorf("host port %d is used by ArozOS itself; pick another one for %s", f.HostPort, forwardLabel(f))
			}
		}
		if name, ok := taken[portUser{f.Proto, f.HostPort}]; ok {
			return fmt.Errorf("host port %d (%s) is already forwarded by the VM %q", f.HostPort, f.Proto, name)
		}
		if err := portFree(f.Proto, f.Bind, f.HostPort); err != nil {
			return fmt.Errorf("host port %d (%s) is already in use on this server", f.HostPort, f.Proto)
		}
	}
	return nil
}

func forwardLabel(f PortForward) string {
	if f.Name != "" {
		return f.Name
	}
	return "guest port " + strconv.Itoa(f.GuestPort)
}

// portFree tries to listen on the port and lets go of it again.
func portFree(proto, bind string, port int) error {
	addr := net.JoinHostPort(bind, strconv.Itoa(port))
	if proto == "udp" {
		c, err := net.ListenPacket("udp", addr)
		if err != nil {
			return err
		}
		return c.Close()
	}
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	return l.Close()
}
