package qemu

import (
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestQMPCommandsAndEvents(t *testing.T) {
	sock := filepath.Join(shortTempDir(t), "q.sock")
	srv := startFakeQMP(t, sock, func(cmd string, args json.RawMessage) (interface{}, *QMPError, []string, bool) {
		switch cmd {
		case "query-status":
			return map[string]interface{}{"status": "paused", "running": false}, nil, []string{"STOP"}, false
		case "echo":
			return json.RawMessage(args), nil, nil, false
		case "quit":
			return nil, nil, []string{"SHUTDOWN"}, true
		}
		return nil, &QMPError{Class: "CommandNotFound", Desc: "no " + cmd}, nil, false
	})
	defer srv.Close()

	var mu sync.Mutex
	events := []string{}
	c, err := DialQMP(sock, 2*time.Second, func(e QMPEvent) {
		mu.Lock()
		events = append(events, e.Event)
		mu.Unlock()
	})
	if err != nil {
		t.Fatal(err)
	}
	if c.Version != "7.2.0" {
		t.Errorf("version from greeting = %q", c.Version)
	}
	st, err := c.QueryStatus(time.Second)
	if err != nil || st.Status != "paused" || st.Running {
		t.Fatalf("QueryStatus = %+v, %v", st, err)
	}
	ret, err := c.Execute("echo", map[string]int{"n": 7}, time.Second)
	if err != nil || string(ret) != `{"n":7}` {
		t.Fatalf("echo = %s, %v", ret, err)
	}
	_, err = c.Execute("bogus", nil, time.Second)
	var qe *QMPError
	if !errors.As(err, &qe) || qe.Class != "CommandNotFound" {
		t.Fatalf("want a QMPError, got %v", err)
	}

	// Concurrent commands each get their own reply.
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ret, err := c.Execute("echo", map[string]int{"n": i}, 2*time.Second)
			var v struct{ N int }
			if err != nil || json.Unmarshal(ret, &v) != nil || v.N != i {
				t.Errorf("concurrent echo %d got %s, %v", i, ret, err)
			}
		}(i)
	}
	wg.Wait()

	if _, err := c.Execute("quit", nil, time.Second); err != nil {
		t.Fatalf("quit: %v", err)
	}
	select {
	case <-c.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("Done not closed after QEMU hung up")
	}
	if _, err := c.Execute("query-status", nil, time.Second); !errors.Is(err, ErrQMPClosed) {
		t.Errorf("command after close: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(events) != 2 || events[0] != "STOP" || events[1] != "SHUTDOWN" {
		t.Errorf("events = %v", events)
	}
}

func TestQMPTimeoutAndBadPeer(t *testing.T) {
	dir := shortTempDir(t)
	// A server that never answers commands.
	silent := filepath.Join(dir, "s.sock")
	ln, err := net.Listen("unix", silent)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Write([]byte(`{"QMP":{"version":{"qemu":{"major":6,"minor":2,"micro":0}}}}` + "\n"))
			buf := make([]byte, 512)
			c.Read(buf)
			c.Write([]byte(`{"return":{}}` + "\n"))
			for {
				if _, err := c.Read(buf); err != nil {
					return
				}
			}
		}
	}()
	c, err := DialQMP(silent, time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Execute("query-status", nil, 150*time.Millisecond); err == nil {
		t.Errorf("expected a timeout")
	}
	c.Close()

	// Something that is not QMP.
	other := filepath.Join(dir, "o.sock")
	ln2, _ := net.Listen("unix", other)
	defer ln2.Close()
	go func() {
		c, err := ln2.Accept()
		if err == nil {
			c.Write([]byte(`{"hello":"world"}` + "\n"))
		}
	}()
	if _, err := DialQMP(other, time.Second, nil); err == nil {
		t.Errorf("a non-QMP peer must be refused")
	}
	if _, err := DialQMP(filepath.Join(dir, "none.sock"), time.Second, nil); err == nil {
		t.Errorf("a missing socket must fail")
	}
}

func TestQMPBlockStats(t *testing.T) {
	sock := filepath.Join(shortTempDir(t), "b.sock")
	srv := startFakeQMP(t, sock, func(cmd string, _ json.RawMessage) (interface{}, *QMPError, []string, bool) {
		return []map[string]interface{}{
			{"qdev": "disk0-dev", "stats": map[string]uint64{"rd_bytes": 100, "wr_bytes": 10}},
			{"qdev": "cd0", "stats": map[string]uint64{"rd_bytes": 5, "wr_bytes": 0}},
		}, nil, nil, false
	})
	defer srv.Close()
	c, err := DialQMP(sock, time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	rd, wr, err := c.BlockStats(time.Second)
	if err != nil || rd != 105 || wr != 10 {
		t.Errorf("BlockStats = %d, %d, %v", rd, wr, err)
	}
}
