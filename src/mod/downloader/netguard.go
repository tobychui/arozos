package downloader

import (
	"net"
	"time"

	"imuslab.com/arozos/mod/netguard"
)

/*
	Network guard

	Non-admin users may only download from public addresses. Every
	connection of their downloads (redirect targets, FTP data connections,
	SFTP, torrent trackers and web seeds) is dialled through newDialer,
	which uses mod/netguard: the host is resolved there and only the
	addresses that passed the check are dialled, which also defeats DNS
	rebinding.
*/

// newDialer returns the dial function of a download; for a non-admin
// (allowPrivate false) it refuses internal addresses with a
// *netguard.BlockedAddressError.
func newDialer(allowPrivate bool) netguard.DialFunc {
	return netguard.Dialer(&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}, allowPrivate)
}
