package netguard

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestIsBlockedIP(t *testing.T) {
	tests := []struct {
		ip      string
		blocked bool
	}{
		{"127.0.0.1", true},
		{"127.8.9.10", true},
		{"10.1.2.3", true},
		{"172.16.0.1", true},
		{"192.168.1.1", true},
		{"169.254.169.254", true}, //Cloud metadata
		{"100.64.0.1", true},
		{"0.0.0.0", true},
		{"224.0.0.1", true},
		{"255.255.255.255", true},
		{"192.0.2.10", true},
		{"::1", true},
		{"::", true},
		{"fe80::1", true},
		{"fc00::1", true},
		{"fd12:3456::1", true},
		{"ff02::1", true},
		{"::ffff:127.0.0.1", true},  //IPv4 mapped
		{"::ffff:10.0.0.1", true},   //IPv4 mapped
		{"64:ff9b::7f00:1", true},   //NAT64 of 127.0.0.1
		{"64:ff9b::a00:1", true},    //NAT64 of 10.0.0.1
		{"64:ff9b::808:808", false}, //NAT64 of 8.8.8.8
		{"8.8.8.8", false},
		{"93.184.216.34", false},
		{"1.1.1.1", false},
		{"2606:4700:4700::1111", false},
		{"2001:4860:4860::8888", false},
	}
	for _, tc := range tests {
		ip := net.ParseIP(tc.ip)
		if ip == nil {
			t.Fatalf("bad test address %s", tc.ip)
		}
		if got := IsBlockedIP(ip); got != tc.blocked {
			t.Errorf("IsBlockedIP(%s) = %v, want %v", tc.ip, got, tc.blocked)
		}
	}
	if !IsBlockedIP(nil) {
		t.Errorf("a nil address is not blocked")
	}
	if !IsBlockedAddr(netip.Addr{}) {
		t.Errorf("the zero netip.Addr is not blocked")
	}
}

// withLookup replaces the resolver for one test.
func withLookup(t *testing.T, table map[string][]string) {
	t.Helper()
	old := lookupIP
	lookupIP = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		addrs, ok := table[host]
		if !ok {
			return nil, errors.New("no such host " + host)
		}
		var out []net.IPAddr
		for _, a := range addrs {
			out = append(out, net.IPAddr{IP: net.ParseIP(a)})
		}
		return out, nil
	}
	t.Cleanup(func() { lookupIP = old })
}

func TestResolvePublic(t *testing.T) {
	withLookup(t, map[string][]string{
		"public.example":  {"93.184.216.34"},
		"rebind.example":  {"127.0.0.1"},
		"mixed.example":   {"10.0.0.5", "93.184.216.34", "2606:4700::1"},
		"private.example": {"192.168.0.10", "fd00::1"},
		"empty.example":   {},
	})
	tests := []struct {
		network string
		host    string
		want    []string
		blocked bool
		fails   bool
	}{
		{"tcp", "public.example", []string{"93.184.216.34"}, false, false},
		{"tcp", "rebind.example", nil, true, false},
		{"tcp", "private.example", nil, true, false},
		{"tcp", "mixed.example", []string{"93.184.216.34", "2606:4700::1"}, false, false},
		{"tcp4", "mixed.example", []string{"93.184.216.34"}, false, false},
		{"tcp6", "mixed.example", []string{"2606:4700::1"}, false, false},
		{"udp6", "public.example", nil, false, true},
		{"tcp", "127.0.0.1", nil, true, false},
		{"tcp", "8.8.8.8", []string{"8.8.8.8"}, false, false},
		{"tcp", "empty.example", nil, false, true},
		{"tcp", "unknown.example", nil, false, true},
	}
	for _, tc := range tests {
		ips, err := ResolvePublic(context.Background(), tc.network, tc.host)
		var be *BlockedAddressError
		if tc.blocked {
			if !errors.As(err, &be) {
				t.Errorf("%s %s: error %v, want BlockedAddressError", tc.network, tc.host, err)
			}
			continue
		}
		if tc.fails {
			if err == nil || errors.As(err, &be) {
				t.Errorf("%s %s: error %v, want a lookup error", tc.network, tc.host, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s %s: %v", tc.network, tc.host, err)
			continue
		}
		var got []string
		for _, ip := range ips {
			got = append(got, ip.String())
		}
		if strings.Join(got, ",") != strings.Join(tc.want, ",") {
			t.Errorf("%s %s = %v, want %v", tc.network, tc.host, got, tc.want)
		}
	}
}

func TestGuardedDialer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	}))
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")
	_, port, _ := net.SplitHostPort(addr)
	withLookup(t, map[string][]string{"sneaky.example": {"127.0.0.1"}})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, target := range []string{addr, net.JoinHostPort("sneaky.example", port)} {
		conn, err := Dialer(nil, false)(ctx, "tcp", target)
		if err == nil {
			conn.Close()
			t.Errorf("guarded dial to %s succeeded", target)
			continue
		}
		var be *BlockedAddressError
		if !errors.As(err, &be) {
			t.Errorf("guarded dial to %s: %v, want BlockedAddressError", target, err)
		}
	}
	conn, err := Dialer(nil, true)(ctx, "tcp", addr)
	if err != nil {
		t.Fatalf("admin dial: %v", err)
	}
	conn.Close()
}

func TestGuardedPacketConn(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("no UDP: %v", err)
	}
	defer pc.Close()
	g := PacketConn{pc}
	_, err = g.WriteTo([]byte("x"), pc.LocalAddr())
	var be *BlockedAddressError
	if !errors.As(err, &be) {
		t.Fatalf("UDP write to loopback: %v, want BlockedAddressError", err)
	}
}
