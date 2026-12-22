package qemu

/*
	vnc.go

	The VM screen in the browser. QEMU serves VNC on a unix socket only; this
	endpoint upgrades an authenticated admin request to a WebSocket and copies
	bytes both ways, which is what noVNC expects (binary frames carrying the
	raw RFB stream). Only same-origin pages may open it, so another web site
	cannot reach a VM's screen with the admin's cookie.
*/

import (
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"imuslab.com/arozos/mod/utils"
)

var vncUpgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	Subprotocols:    []string{"binary"},
	CheckOrigin:     sameOrigin,
}

// sameOrigin accepts requests without an Origin (non-browser clients) and
// those whose Origin host is the host they were sent to.
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

// HandleConsole bridges a WebSocket to the VM's VNC socket: ?id=
func (m *Manager) HandleConsole(w http.ResponseWriter, r *http.Request) {
	id, err := utils.GetPara(r, "id")
	if err != nil {
		http.Error(w, "missing id", http.StatusBadRequest)
		return
	}
	// Refuse foreign pages before the VM's screen is even opened.
	if !sameOrigin(r) {
		http.Error(w, "cross-origin request refused", http.StatusForbidden)
		return
	}
	sock, err := m.VNCSocket(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	backend, err := net.DialTimeout("unix", sock, 5*time.Second)
	if err != nil {
		http.Error(w, "the VM screen is not reachable", http.StatusBadGateway)
		return
	}
	conn, err := vncUpgrader.Upgrade(w, r, nil)
	if err != nil {
		backend.Close()
		return
	}
	bridge(conn, backend)
}

// bridge copies between a WebSocket and a stream until either side ends.
func bridge(ws *websocket.Conn, backend net.Conn) {
	defer ws.Close()
	defer backend.Close()
	go func() {
		buf := make([]byte, 64*1024)
		for {
			n, err := backend.Read(buf)
			if n > 0 {
				if werr := ws.WriteMessage(websocket.BinaryMessage, buf[:n]); werr != nil {
					break
				}
			}
			if err != nil {
				break
			}
		}
		ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "VM screen closed"), time.Now().Add(time.Second))
		ws.Close()
	}()
	for {
		mt, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if mt != websocket.BinaryMessage && mt != websocket.TextMessage {
			continue
		}
		if _, err := backend.Write(data); err != nil {
			return
		}
	}
}
