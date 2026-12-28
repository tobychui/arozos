package mcp

import (
	"bufio"
	"bytes"
	"io"
	"strconv"
	"time"
)

// event is one event of a text/event-stream answer.
type event struct {
	name  string
	data  []byte
	id    string
	retry time.Duration
}

type eventReader struct {
	r *bufio.Reader
}

func newEventReader(r io.Reader) *eventReader {
	return &eventReader{r: bufio.NewReader(r)}
}

// next reads one event. An event that the end of the stream cuts off comes
// together with the error, as some servers leave out the last empty line.
func (e *eventReader) next() (event, error) {
	var out event
	started := false
	for {
		line, err := e.r.ReadBytes('\n')
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))
		if len(line) == 0 {
			if err != nil {
				return out, err
			}
			if started {
				return out, nil
			}
			continue
		}
		started = true
		field, value, _ := bytes.Cut(line, []byte(":"))
		value = bytes.TrimPrefix(value, []byte(" "))
		switch string(field) {
		case "event":
			out.name = string(value)
		case "data":
			if out.data != nil {
				out.data = append(out.data, '\n')
			}
			out.data = append(out.data, value...)
			if out.data == nil {
				out.data = []byte{}
			}
		case "id":
			out.id = string(value)
		case "retry":
			if ms, perr := strconv.Atoi(string(value)); perr == nil && ms > 0 && ms < 3600000 {
				out.retry = time.Duration(ms) * time.Millisecond
			}
		}
		if err != nil {
			return out, err
		}
	}
}
