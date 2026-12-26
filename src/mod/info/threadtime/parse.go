package threadtime

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

// clockTick is the unit of the times in /proc/<pid>/stat. The kernel always
// reports them in USER_HZ, which is 100 on every platform Go runs on.
const clockTick = 10 * time.Millisecond

// parseSchedstat reads the first field of a schedstat file: the
// nanoseconds spent on a processor
func parseSchedstat(s string) (time.Duration, error) {
	fields := strings.Fields(s)
	if len(fields) < 1 {
		return 0, errors.New("empty schedstat")
	}
	ns, err := strconv.ParseInt(fields[0], 10, 64)
	if err != nil {
		return 0, err
	}
	return time.Duration(ns), nil
}

// parseStat adds the user and system time of a stat file. The name in
// brackets may hold spaces and brackets itself, so fields count from the
// last closing one.
func parseStat(s string) (time.Duration, error) {
	end := strings.LastIndexByte(s, ')')
	if end < 0 {
		return 0, errors.New("invalid stat line")
	}
	fields := strings.Fields(s[end+1:]) //fields[0] is the state, field 3 of the line
	if len(fields) < 13 {
		return 0, errors.New("short stat line")
	}
	user, err := strconv.ParseInt(fields[11], 10, 64)
	if err != nil {
		return 0, err
	}
	system, err := strconv.ParseInt(fields[12], 10, 64)
	if err != nil {
		return 0, err
	}
	return time.Duration(user+system) * clockTick, nil
}
