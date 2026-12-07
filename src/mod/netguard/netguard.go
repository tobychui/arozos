// Package netguard keeps connections that a user who is not an administrator
// causes off the local network.
//
// A link, a mail server or a tracker is a host typed in (or handed over) by a
// user, so without a check any user could make the server open connections to
// the router, to cloud metadata at 169.254.169.254 or to services bound to
// localhost. Dialer resolves the host itself and connects only to the
// addresses that pass IsBlockedIP. Checking the address that is actually
// dialled, rather than the name in a link, also covers redirects and DNS
// rebinding: every connection of an HTTP client built on it is checked.
//
// Users: the Web Downloader (mod/downloader) and the AGI http library.
package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
)

// BlockedAddressError is returned when a connection is refused because every
// address of the host is internal.
type BlockedAddressError struct {
	Host string
}

func (e *BlockedAddressError) Error() string {
	return "Only administrators may connect to the local network (" + e.Host + ")"
}

var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       //"This network"
	netip.MustParsePrefix("100.64.0.0/10"),   //Carrier grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),    //IETF protocol assignments
	netip.MustParsePrefix("198.18.0.0/15"),   //Benchmarking
	netip.MustParsePrefix("240.0.0.0/4"),     //Reserved, includes broadcast
	netip.MustParsePrefix("64:ff9b:1::/48"),  //Local use IPv4/IPv6 translation
	netip.MustParsePrefix("2001:db8::/32"),   //Documentation
	netip.MustParsePrefix("fec0::/10"),       //Deprecated site local
	netip.MustParsePrefix("100::/64"),        //Discard only
	netip.MustParsePrefix("2001::/23"),       //IETF protocol assignments
	netip.MustParsePrefix("192.88.99.0/24"),  //6to4 relay anycast
	netip.MustParsePrefix("192.0.2.0/24"),    //Documentation
	netip.MustParsePrefix("198.51.100.0/24"), //Documentation
	netip.MustParsePrefix("203.0.113.0/24"),  //Documentation
}

var nat64 = netip.MustParsePrefix("64:ff9b::/96")

// IsBlockedIP reports whether ip is an internal address: loopback, private,
// link local, multicast, unspecified and other special purpose ranges, also
// when wrapped in IPv6. An address that cannot be read is blocked.
func IsBlockedIP(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	return IsBlockedAddr(addr)
}

// IsBlockedAddr is IsBlockedIP for a netip.Addr.
func IsBlockedAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return true
	}
	addr = addr.Unmap()
	if addr.Zone() != "" {
		return true
	}
	if addr.Is6() && nat64.Contains(addr) {
		//The last 4 bytes are the IPv4 address it reaches
		b := addr.As16()
		return IsBlockedAddr(netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}))
	}
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsUnspecified() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsInterfaceLocalMulticast() || addr.IsMulticast() {
		return true
	}
	for _, p := range blockedPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// DialFunc is the signature of net.Dialer.DialContext
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// lookupIP resolves a host name; replaced in tests
var lookupIP = func(ctx context.Context, host string) ([]net.IPAddr, error) {
	return net.DefaultResolver.LookupIPAddr(ctx, host)
}

// Dialer returns the dial function of d. With allowPrivate false (a user who
// is not an administrator) it refuses internal addresses: the host is
// resolved here and only its public addresses are dialled, never the name
// again, so a DNS answer cannot change between the check and the dial. The
// error is a *BlockedAddressError when the host has no public address.
func Dialer(d *net.Dialer, allowPrivate bool) DialFunc {
	if d == nil {
		d = &net.Dialer{}
	}
	if allowPrivate {
		return d.DialContext
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := ResolvePublic(ctx, network, host)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, ip := range ips {
			conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
}

// ResolvePublic resolves host and keeps the public addresses of the
// network's family. It fails with *BlockedAddressError when none is left.
func ResolvePublic(ctx context.Context, network string, host string) ([]net.IP, error) {
	var candidates []net.IP
	if ip := net.ParseIP(host); ip != nil {
		candidates = []net.IP{ip}
	} else {
		addrs, err := lookupIP(ctx, host)
		if err != nil {
			return nil, err
		}
		for _, a := range addrs {
			if a.Zone != "" {
				continue
			}
			candidates = append(candidates, a.IP)
		}
	}
	var ips []net.IP
	family := 0 //Addresses of the network's family
	for _, ip := range candidates {
		is4 := ip.To4() != nil
		if (network == "tcp4" || network == "udp4") && !is4 {
			continue
		}
		if (network == "tcp6" || network == "udp6") && is4 {
			continue
		}
		family++
		if IsBlockedIP(ip) {
			continue
		}
		ips = append(ips, ip)
	}
	if len(ips) == 0 {
		if family == 0 {
			return nil, errors.New("Cannot find the address of " + host)
		}
		return nil, &BlockedAddressError{Host: host}
	}
	return ips, nil
}

// PacketConn refuses to send UDP packets to internal addresses, for
// protocols that pick their peers from untrusted input (torrent trackers).
type PacketConn struct {
	net.PacketConn
}

func (c PacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	if ua, ok := addr.(*net.UDPAddr); ok && IsBlockedIP(ua.IP) {
		return 0, &BlockedAddressError{Host: ua.IP.String()}
	}
	return c.PacketConn.WriteTo(p, addr)
}
