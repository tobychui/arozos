//go:build linux || darwin || freebsd

package qemu

import (
	"errors"
	"net"
	"os"
	"syscall"
)

// writeWithFile sends b with f's descriptor attached (SCM_RIGHTS).
func writeWithFile(conn net.Conn, b []byte, f *os.File) error {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("passing files needs a unix socket")
	}
	_, _, err := uc.WriteMsgUnix(b, syscall.UnixRights(int(f.Fd())), nil)
	return err
}
