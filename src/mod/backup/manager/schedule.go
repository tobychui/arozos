package manager

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Schedule types.
const (
	ScheduleManual   = "manual"   // only when someone presses Run now
	ScheduleInterval = "interval" // every Every minutes
	ScheduleDaily    = "daily"    // every day at At
	ScheduleWeekly   = "weekly"   // on Days at At
	ScheduleCron     = "cron"     // a five-field cron expression
	// ScheduleConnected runs when the backup drive appears, such as a USB
	// disk being plugged in, and again every Every minutes while it stays
	// (0: once each time it appears). Drives only, not servers.
	ScheduleConnected = "connected"
)

// Limits of a schedule.
const (
	MinInterval = 5           // minutes
	MaxInterval = 7 * 24 * 60 // a week, in minutes
)

// Schedule says when a job runs by itself. Times are the server's local
// time. A run that was due while the server was off runs once as soon as
// the server is back.
type Schedule struct {
	Type  string `json:"type"`
	Every int    `json:"every,omitempty"` // interval, connected: minutes between runs
	At    string `json:"at,omitempty"`    // daily, weekly: "HH:MM"
	Days  []int  `json:"days,omitempty"`  // weekly: 0 Sunday to 6 Saturday
	Cron  string `json:"cron,omitempty"`  // cron: "minute hour day month weekday"
	// Window limits when scheduled runs may start; runs that fall due
	// outside it wait for it to open. Run now ignores it.
	Window *Window `json:"window,omitempty"`
}

// Window is a daily span of local time, "HH:MM" to "HH:MM". A window whose
// end is before its start runs over midnight.
type Window struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// parseClock reads "HH:MM" as minutes after midnight.
func parseClock(s string) (int, error) {
	h, m, ok := strings.Cut(strings.TrimSpace(s), ":")
	if !ok {
		return 0, fmt.Errorf("%q is not a time of day (HH:MM)", s)
	}
	hh, err1 := strconv.Atoi(h)
	mm, err2 := strconv.Atoi(m)
	if err1 != nil || err2 != nil || hh < 0 || hh > 23 || mm < 0 || mm > 59 || len(m) != 2 {
		return 0, fmt.Errorf("%q is not a time of day (HH:MM)", s)
	}
	return hh*60 + mm, nil
}

// Validate checks the schedule.
func (s Schedule) Validate() error {
	switch s.Type {
	case ScheduleManual:
	case ScheduleInterval:
		if s.Every < MinInterval || s.Every > MaxInterval {
			return fmt.Errorf("the interval must be between %d minutes and %d days", MinInterval, MaxInterval/1440)
		}
	case ScheduleDaily, ScheduleLive:
		if _, err := parseClock(s.At); err != nil {
			return err
		}
	case ScheduleWeekly:
		if _, err := parseClock(s.At); err != nil {
			return err
		}
		if len(s.Days) == 0 {
			return errors.New("pick at least one day of the week")
		}
		for _, d := range s.Days {
			if d < 0 || d > 6 {
				return fmt.Errorf("%d is not a day of the week (0 to 6)", d)
			}
		}
	case ScheduleCron:
		if _, err := ParseCron(s.Cron); err != nil {
			return err
		}
	case ScheduleConnected:
		if s.Every != 0 && (s.Every < MinInterval || s.Every > MaxInterval) {
			return fmt.Errorf("the interval must be between %d minutes and %d days", MinInterval, MaxInterval/1440)
		}
	case ScheduleAfter:
	default:
		return fmt.Errorf("unknown schedule %q", s.Type)
	}
	if s.Window != nil {
		from, err := parseClock(s.Window.From)
		if err != nil {
			return err
		}
		to, err := parseClock(s.Window.To)
		if err != nil {
			return err
		}
		if from == to {
			return errors.New("the run window must not start and end at the same time")
		}
	}
	return nil
}

// Next returns the first time after t the schedule is due, or the zero time
// for a manual schedule (or one that is never due).
func (s Schedule) Next(t time.Time) time.Time {
	switch s.Type {
	case ScheduleInterval:
		if s.Every <= 0 {
			return time.Time{}
		}
		return t.Add(time.Duration(s.Every) * time.Minute)
	case ScheduleDaily, ScheduleWeekly, ScheduleLive:
		at, err := parseClock(s.At)
		if err != nil {
			return time.Time{}
		}
		days := map[time.Weekday]bool{}
		for _, d := range s.Days {
			days[time.Weekday(d)] = true
		}
		day := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
		for i := 0; i < 8; i++ {
			d := day.AddDate(0, 0, i)
			cand := time.Date(d.Year(), d.Month(), d.Day(), at/60, at%60, 0, 0, t.Location())
			if !cand.After(t) {
				continue
			}
			if s.Type == ScheduleWeekly && !days[cand.Weekday()] {
				continue
			}
			return cand
		}
		return time.Time{}
	case ScheduleCron:
		c, err := ParseCron(s.Cron)
		if err != nil {
			return time.Time{}
		}
		return c.Next(t)
	}
	return time.Time{}
}

// Period is the usual time between two runs, used to judge whether a
// backup is overdue; 0 for a manual schedule, or one that waits for a
// drive.
func (s Schedule) Period(now time.Time) time.Duration {
	switch s.Type {
	case ScheduleInterval:
		return time.Duration(s.Every) * time.Minute
	case ScheduleDaily, ScheduleLive:
		return 24 * time.Hour
	case ScheduleWeekly:
		if len(s.Days) == 0 {
			return 0
		}
		return 7 * 24 * time.Hour / time.Duration(len(uniqueDays(s.Days)))
	case ScheduleCron:
		a := s.Next(now)
		if a.IsZero() {
			return 0
		}
		b := s.Next(a)
		if b.IsZero() {
			return 0
		}
		return b.Sub(a)
	}
	return 0
}

func uniqueDays(days []int) map[int]bool {
	m := map[int]bool{}
	for _, d := range days {
		m[d] = true
	}
	return m
}

// InWindow reports whether a scheduled run may start at t.
func (s Schedule) InWindow(t time.Time) bool {
	if s.Window == nil {
		return true
	}
	from, err1 := parseClock(s.Window.From)
	to, err2 := parseClock(s.Window.To)
	if err1 != nil || err2 != nil {
		return true
	}
	now := t.Hour()*60 + t.Minute()
	if from < to {
		return now >= from && now < to
	}
	return now >= from || now < to
}

// Cron is a parsed five-field cron expression: minute, hour, day of month,
// month, day of week. Each field takes "*", numbers, ranges "a-b", lists
// "a,b" and steps "*/n" or "a-b/n". Sunday is 0 (7 is accepted too). As in
// classic cron, when both the day of month and the day of week are
// restricted, a day matching either one counts.
type Cron struct {
	minute, hour, dom, month, dow uint64
	domAny, dowAny                bool
}

// ParseCron reads a cron expression.
func ParseCron(expr string) (*Cron, error) {
	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, fmt.Errorf("a cron expression has five fields (minute hour day month weekday), %q has %d", expr, len(fields))
	}
	c := &Cron{}
	var err error
	if c.minute, _, err = cronField(fields[0], 0, 59); err != nil {
		return nil, fmt.Errorf("minute: %w", err)
	}
	if c.hour, _, err = cronField(fields[1], 0, 23); err != nil {
		return nil, fmt.Errorf("hour: %w", err)
	}
	if c.dom, c.domAny, err = cronField(fields[2], 1, 31); err != nil {
		return nil, fmt.Errorf("day of month: %w", err)
	}
	if c.month, _, err = cronField(fields[3], 1, 12); err != nil {
		return nil, fmt.Errorf("month: %w", err)
	}
	if c.dow, c.dowAny, err = cronField(fields[4], 0, 7); err != nil {
		return nil, fmt.Errorf("day of week: %w", err)
	}
	if c.dow&(1<<7) != 0 {
		c.dow |= 1 // 7 is Sunday too
	}
	return c, nil
}

// cronField parses one field into a bit set; any reports a bare "*".
func cronField(f string, lo, hi int) (uint64, bool, error) {
	if f == "*" {
		var all uint64
		for i := lo; i <= hi; i++ {
			all |= 1 << uint(i)
		}
		return all, true, nil
	}
	var set uint64
	for _, part := range strings.Split(f, ",") {
		rng, stepText, hasStep := strings.Cut(part, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(stepText)
			if err != nil || n < 1 || n > hi {
				return 0, false, fmt.Errorf("bad step %q", stepText)
			}
			step = n
		}
		a, b := lo, hi
		if rng != "*" {
			x, y, isRange := strings.Cut(rng, "-")
			n, err := strconv.Atoi(x)
			if err != nil || n < lo || n > hi {
				return 0, false, fmt.Errorf("%q is out of range %d-%d", x, lo, hi)
			}
			a, b = n, n
			if isRange {
				m, err := strconv.Atoi(y)
				if err != nil || m < n || m > hi {
					return 0, false, fmt.Errorf("bad range %q", rng)
				}
				b = m
			} else if hasStep {
				b = hi
			}
		}
		for i := a; i <= b; i += step {
			set |= 1 << uint(i)
		}
	}
	if set == 0 {
		return 0, false, fmt.Errorf("%q matches nothing", f)
	}
	return set, false, nil
}

func (c *Cron) dayMatches(t time.Time) bool {
	dom := c.dom&(1<<uint(t.Day())) != 0
	dow := c.dow&(1<<uint(t.Weekday())) != 0
	switch {
	case c.domAny && c.dowAny:
		return true
	case c.domAny:
		return dow
	case c.dowAny:
		return dom
	}
	return dom || dow
}

// Next returns the first matching minute after t, or the zero time when
// nothing matches within five years (such as February 30th).
func (c *Cron) Next(t time.Time) time.Time {
	t = t.Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(5, 0, 0)
	for t.Before(limit) {
		if c.month&(1<<uint(t.Month())) == 0 {
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, t.Location())
			continue
		}
		if !c.dayMatches(t) {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, t.Location())
			continue
		}
		if c.hour&(1<<uint(t.Hour())) == 0 {
			t = time.Date(t.Year(), t.Month(), t.Day(), t.Hour()+1, 0, 0, 0, t.Location())
			continue
		}
		if c.minute&(1<<uint(t.Minute())) == 0 {
			t = t.Add(time.Minute)
			continue
		}
		return t
	}
	return time.Time{}
}
