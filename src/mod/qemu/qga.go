package qemu

/*
	qga.go

	The QEMU guest agent: a small service inside the guest (qemu-guest-agent
	on Linux, the VirtIO guest tools on Windows) reached through the
	virtio-serial channel every VM has (org.qemu.guest_agent.0, the qga.sock
	socket in the run folder). With it ArozOS can ask the guest operating
	system itself to shut down, which works even when a desktop answers the
	ACPI power button with a dialog, and can show the guest's OS and addresses.

	Protocol: JSON commands like QMP, without greeting. Nothing tells whether
	an agent listens, and old answers may still sit in the channel, so every
	session starts with guest-sync-delimited: the agent answers a random id
	after a 0xFF byte, and only that answer counts. No answer in time means no
	agent. Everything read comes from the guest and is size limited.
*/

import (
	"bufio"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sort"
	"strings"
	"time"
)

// AgentInfo is what the guest agent reports.
type AgentInfo struct {
	Connected bool     `json:"connected"`
	OS        string   `json:"os,omitempty"`
	IPs       []string `json:"ips,omitempty"`
	CheckedAt int64    `json:"checkedAt,omitempty"`
}

// ErrNoAgent means no guest agent answered.
var ErrNoAgent = errors.New("no guest agent answers in the VM")

const qgaReadLimit = 4 << 20

type qgaSession struct {
	conn net.Conn
	r    *bufio.Reader
}

type qgaReply struct {
	Return json.RawMessage `json:"return"`
	Error  *QMPError       `json:"error"`
}

// dialQGA connects to a guest agent socket and synchronises with the agent.
func dialQGA(path string, timeout time.Duration) (*qgaSession, error) {
	conn, err := net.DialTimeout("unix", path, timeout)
	if err != nil {
		return nil, err
	}
	s := &qgaSession{conn: conn, r: bufio.NewReader(io.LimitReader(conn, qgaReadLimit))}
	if err := s.sync(timeout); err != nil {
		conn.Close()
		return nil, err
	}
	return s, nil
}

func (s *qgaSession) Close() error { return s.conn.Close() }

func (s *qgaSession) sync(timeout time.Duration) error {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return err
	}
	id := int64(binary.BigEndian.Uint64(b[:]) >> 12) // stays exact as a JSON number
	cmd, _ := json.Marshal(map[string]interface{}{"execute": "guest-sync-delimited", "arguments": map[string]int64{"id": id}})
	s.conn.SetDeadline(time.Now().Add(timeout))
	defer s.conn.SetDeadline(time.Time{})
	// A leading 0xFF makes the agent drop any half-read command.
	if _, err := s.conn.Write(append(append([]byte{0xff}, cmd...), '\n')); err != nil {
		return err
	}
	for {
		// The answer follows a 0xFF byte; anything before it is stale.
		if _, err := s.r.ReadBytes(0xff); err != nil {
			return ErrNoAgent
		}
		rep, err := s.readReply()
		if err != nil {
			return ErrNoAgent
		}
		var got int64
		if json.Unmarshal(rep.Return, &got) == nil && got == id {
			return nil
		}
	}
}

// readReply reads one reply. The agent ends every reply with a newline; whole
// lines are read so nothing after the reply is swallowed.
func (s *qgaSession) readReply() (qgaReply, error) {
	var rep qgaReply
	line, err := s.r.ReadBytes('\n')
	if err != nil {
		return rep, err
	}
	err = json.Unmarshal(line, &rep)
	return rep, err
}

// call runs a command and decodes its "return" into out (when not nil).
func (s *qgaSession) call(command string, args interface{}, out interface{}, timeout time.Duration) error {
	msg := map[string]interface{}{"execute": command}
	if args != nil {
		msg["arguments"] = args
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	s.conn.SetDeadline(time.Now().Add(timeout))
	defer s.conn.SetDeadline(time.Time{})
	if _, err := s.conn.Write(append(b, '\n')); err != nil {
		return err
	}
	rep, err := s.readReply()
	if err != nil {
		return err
	}
	if rep.Error != nil {
		return rep.Error
	}
	if out != nil {
		return json.Unmarshal(rep.Return, out)
	}
	return nil
}

// shutdown asks the guest OS to power off. The agent sends no answer when it
// works (the guest goes down); an answer within the wait is an error.
func (s *qgaSession) shutdown(wait time.Duration) error {
	err := s.call("guest-shutdown", map[string]string{"mode": "powerdown"}, nil, wait)
	var qe *QMPError
	if errors.As(err, &qe) {
		return qe
	}
	return nil
}

// info reads the guest's OS name and addresses. Missing commands (older
// agents, Windows without them) just leave the fields empty.
func (s *qgaSession) info(timeout time.Duration) AgentInfo {
	a := AgentInfo{Connected: true, CheckedAt: time.Now().Unix()}
	var osinfo struct {
		PrettyName string `json:"pretty-name"`
		Name       string `json:"name"`
		Version    string `json:"version"`
	}
	if s.call("guest-get-osinfo", nil, &osinfo, timeout) == nil {
		a.OS = osinfo.PrettyName
		if a.OS == "" {
			a.OS = strings.TrimSpace(osinfo.Name + " " + osinfo.Version)
		}
		a.OS = clip(a.OS, 120)
	}
	var ifaces []struct {
		Name string `json:"name"`
		IPs  []struct {
			Type    string `json:"ip-address-type"`
			Address string `json:"ip-address"`
		} `json:"ip-addresses"`
	}
	if s.call("guest-network-get-interfaces", nil, &ifaces, timeout) == nil {
		a.IPs = guestAddresses(ifaces)
	}
	return a
}

// guestAddresses keeps the addresses worth showing: no loopback, no IPv6
// link-local, valid IPs only, at most eight.
func guestAddresses(ifaces []struct {
	Name string `json:"name"`
	IPs  []struct {
		Type    string `json:"ip-address-type"`
		Address string `json:"ip-address"`
	} `json:"ip-addresses"`
}) []string {
	out := []string{}
	for _, i := range ifaces {
		for _, a := range i.IPs {
			ip := net.ParseIP(a.Address)
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
				continue
			}
			out = append(out, ip.String())
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.Contains(out[j], ":") && !strings.Contains(out[i], ":") })
	if len(out) > 8 {
		out = out[:8]
	}
	return out
}

func clip(s string, n int) string {
	r := []rune(strings.Map(func(c rune) rune {
		if c < 0x20 || c == 0x7f {
			return -1
		}
		return c
	}, s))
	if len(r) > n {
		r = r[:n]
	}
	return string(r)
}
