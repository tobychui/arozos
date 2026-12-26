package appstore

import (
	"errors"
	"io/fs"
	"net"
	"strconv"
)

/*
	ports.go

	Finds free ports on this server. Most store apps want one of a few popular
	ports, 8080 above all, which ArozOS itself uses by default.
*/

// unsafePorts are ports browsers refuse to open
var unsafePorts = map[int]bool{
	1719: true, 1720: true, 1723: true, 2049: true, 3659: true, 4045: true, 4190: true, 5060: true, 5061: true,
	6000: true, 6566: true, 6665: true, 6666: true, 6667: true, 6668: true, 6669: true, 6679: true, 6697: true, 10080: true,
}

// portUsers names who uses a port, by "8080/tcp"
type portUsers map[string]string

func portKey(port int, protocol string) string {
	return strconv.Itoa(port) + "/" + protocol
}

// add remembers every port of a range. The first user of a port stays
func (users portUsers) add(ports string, protocol string, user string) {
	first, last, ok := portRange(ports)
	if !ok {
		return
	}
	for port := first; port <= last; port++ {
		if key := portKey(port, protocol); users[key] == "" {
			users[key] = user
		}
	}
}

// portListening reports whether a program of this server uses a port. It can
// only be asked by trying, and a port ArozOS may not use itself, such as 80
// without root, counts as free
func portListening(port int, protocol string) bool {
	address := ":" + strconv.Itoa(port)
	var err error
	if protocol == "udp" {
		var connection net.PacketConn
		if connection, err = net.ListenPacket("udp", address); err == nil {
			connection.Close()
		}
	} else {
		var listener net.Listener
		if listener, err = net.Listen("tcp", address); err == nil {
			listener.Close()
		}
	}
	return err != nil && !errors.Is(err, fs.ErrPermission)
}

// freePort returns the wanted port, or the next one that is free for every
// protocol, or 0. Ports below 1024 move to the 8000s: 80 to 8080, 443 to 8443
func freePort(wanted int, taken func(port int) bool) int {
	if !taken(wanted) {
		return wanted
	}
	start := wanted + 1
	if wanted < 1024 {
		start = 8000 + wanted
	}
	for port := start; port <= 65535; port++ {
		if !unsafePorts[port] && !taken(port) {
			return port
		}
	}
	return 0
}
