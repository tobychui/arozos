//go:build !linux && !darwin && !freebsd

package qemu

import (
	"net"
	"os"
)

func writeWithFile(net.Conn, []byte, *os.File) error { return errNotSupported }
