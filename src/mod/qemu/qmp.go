package qemu

/*
	qmp.go

	A small client for QMP, QEMU's JSON control protocol, over a unix socket.

	QEMU greets with {"QMP": {...}}, waits for qmp_capabilities, then answers
	commands with {"return": ...} or {"error": {...}} carrying back the "id" we
	sent, and interleaves asynchronous {"event": ...} messages. One reader
	goroutine routes replies to the waiting command by id and hands events to
	the callback. QEMU serves one QMP client per socket at a time, so the
	manager keeps one connection open per running VM.
*/

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"strconv"
	"sync"
	"time"
)

// QMPError is an error answer from QEMU.
type QMPError struct {
	Class string `json:"class"`
	Desc  string `json:"desc"`
}

func (e *QMPError) Error() string { return e.Desc }

// QMPEvent is an asynchronous event.
type QMPEvent struct {
	Event     string          `json:"event"`
	Data      json.RawMessage `json:"data,omitempty"`
	Timestamp struct {
		Seconds      int64 `json:"seconds"`
		Microseconds int64 `json:"microseconds"`
	} `json:"timestamp"`
}

type qmpMessage struct {
	QMP    json.RawMessage `json:"QMP,omitempty"`
	ID     json.RawMessage `json:"id,omitempty"`
	Return json.RawMessage `json:"return,omitempty"`
	Error  *QMPError       `json:"error,omitempty"`
	QMPEvent
}

type qmpReply struct {
	ret json.RawMessage
	err error
}

// ErrQMPClosed is returned for commands on a closed connection.
var ErrQMPClosed = errors.New("the VM control connection is closed")

// QMPClient is one QMP connection.
type QMPClient struct {
	conn    net.Conn
	wmu     sync.Mutex
	mu      sync.Mutex
	pending map[string]chan qmpReply
	next    uint64
	onEvent func(QMPEvent)
	done    chan struct{}
	once    sync.Once
	err     error
	Version string // QEMU version from the greeting
}

// DialQMP connects to a QMP socket and negotiates capabilities. onEvent runs
// on the reader goroutine and must not block or call Execute.
func DialQMP(path string, timeout time.Duration, onEvent func(QMPEvent)) (*QMPClient, error) {
	conn, err := net.DialTimeout("unix", path, timeout)
	if err != nil {
		return nil, err
	}
	c, err := newQMPClient(conn, timeout, onEvent)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return c, nil
}

func newQMPClient(conn net.Conn, timeout time.Duration, onEvent func(QMPEvent)) (*QMPClient, error) {
	conn.SetDeadline(time.Now().Add(timeout))
	dec := json.NewDecoder(conn)
	var greet struct {
		QMP *struct {
			Version struct {
				QEMU struct {
					Major, Minor, Micro int
				} `json:"qemu"`
			} `json:"version"`
		} `json:"QMP"`
	}
	if err := dec.Decode(&greet); err != nil {
		return nil, errors.New("no QMP greeting: " + err.Error())
	}
	if greet.QMP == nil {
		return nil, errors.New("not a QMP socket")
	}
	if _, err := conn.Write([]byte(`{"execute":"qmp_capabilities"}` + "\n")); err != nil {
		return nil, err
	}
	for {
		var m qmpMessage
		if err := dec.Decode(&m); err != nil {
			return nil, errors.New("QMP negotiation failed: " + err.Error())
		}
		if m.Event != "" {
			continue
		}
		if m.Error != nil {
			return nil, m.Error
		}
		break
	}
	conn.SetDeadline(time.Time{})
	v := greet.QMP.Version.QEMU
	c := &QMPClient{
		conn:    conn,
		pending: map[string]chan qmpReply{},
		onEvent: onEvent,
		done:    make(chan struct{}),
		Version: strconv.Itoa(v.Major) + "." + strconv.Itoa(v.Minor) + "." + strconv.Itoa(v.Micro),
	}
	go c.readLoop(dec)
	return c, nil
}

func (c *QMPClient) readLoop(dec *json.Decoder) {
	for {
		var m qmpMessage
		if err := dec.Decode(&m); err != nil {
			c.shutdown(err)
			return
		}
		if m.Event != "" {
			if c.onEvent != nil {
				c.onEvent(m.QMPEvent)
			}
			continue
		}
		var id string
		if json.Unmarshal(m.ID, &id) != nil {
			continue
		}
		c.mu.Lock()
		ch := c.pending[id]
		delete(c.pending, id)
		c.mu.Unlock()
		if ch == nil {
			continue
		}
		if m.Error != nil {
			ch <- qmpReply{err: m.Error}
		} else {
			ch <- qmpReply{ret: m.Return}
		}
	}
}

func (c *QMPClient) shutdown(err error) {
	c.once.Do(func() {
		c.mu.Lock()
		c.err = err
		for id, ch := range c.pending {
			ch <- qmpReply{err: ErrQMPClosed}
			delete(c.pending, id)
		}
		c.mu.Unlock()
		c.conn.Close()
		close(c.done)
	})
}

// Execute runs a command and returns its "return" value.
func (c *QMPClient) Execute(command string, arguments interface{}, timeout time.Duration) (json.RawMessage, error) {
	return c.execute(command, arguments, nil, timeout)
}

// ExecuteWithFile runs a command and passes an open file to QEMU with it
// (SCM_RIGHTS), as add-fd and getfd expect. QEMU gets its own copy of the
// descriptor; the caller still closes f.
func (c *QMPClient) ExecuteWithFile(command string, arguments interface{}, f *os.File, timeout time.Duration) (json.RawMessage, error) {
	return c.execute(command, arguments, f, timeout)
}

func (c *QMPClient) execute(command string, arguments interface{}, file *os.File, timeout time.Duration) (json.RawMessage, error) {
	c.mu.Lock()
	select {
	case <-c.done:
		c.mu.Unlock()
		return nil, ErrQMPClosed
	default:
	}
	c.next++
	id := "aroz-" + strconv.FormatUint(c.next, 10)
	ch := make(chan qmpReply, 1)
	c.pending[id] = ch
	c.mu.Unlock()

	msg := map[string]interface{}{"execute": command, "id": id}
	if arguments != nil {
		msg["arguments"] = arguments
	}
	b, err := json.Marshal(msg)
	if err != nil {
		c.forget(id)
		return nil, err
	}
	c.wmu.Lock()
	c.conn.SetWriteDeadline(time.Now().Add(timeout))
	if file != nil {
		err = writeWithFile(c.conn, append(b, '\n'), file)
	} else {
		_, err = c.conn.Write(append(b, '\n'))
	}
	c.wmu.Unlock()
	if err != nil {
		c.forget(id)
		c.shutdown(err)
		return nil, ErrQMPClosed
	}

	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case r := <-ch:
		return r.ret, r.err
	case <-t.C:
		c.forget(id)
		return nil, errors.New("QEMU did not answer " + command + " in time")
	}
}

func (c *QMPClient) forget(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// Done is closed when the connection ends (QEMU exited or the socket broke).
func (c *QMPClient) Done() <-chan struct{} { return c.done }

// Close ends the connection; QEMU keeps running.
func (c *QMPClient) Close() error {
	c.shutdown(ErrQMPClosed)
	return nil
}

// StatusInfo is the answer to query-status.
type StatusInfo struct {
	Status  string `json:"status"`
	Running bool   `json:"running"`
}

// QueryStatus asks QEMU for the run state (running, paused, io-error, ...).
func (c *QMPClient) QueryStatus(timeout time.Duration) (StatusInfo, error) {
	var s StatusInfo
	ret, err := c.Execute("query-status", nil, timeout)
	if err != nil {
		return s, err
	}
	err = json.Unmarshal(ret, &s)
	return s, err
}

// BlockStats sums read and written bytes over the VM's disks.
func (c *QMPClient) BlockStats(timeout time.Duration) (rd, wr uint64, err error) {
	ret, err := c.Execute("query-blockstats", nil, timeout)
	if err != nil {
		return 0, 0, err
	}
	var list []struct {
		QDev  string `json:"qdev"`
		Stats struct {
			RdBytes uint64 `json:"rd_bytes"`
			WrBytes uint64 `json:"wr_bytes"`
		} `json:"stats"`
	}
	if err := json.Unmarshal(ret, &list); err != nil {
		return 0, 0, err
	}
	for _, b := range list {
		rd += b.Stats.RdBytes
		wr += b.Stats.WrBytes
	}
	return rd, wr, nil
}
