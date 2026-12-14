package manager

import (
	"testing"
	"time"
)

func at(s string) time.Time {
	t, err := time.ParseInLocation("2006-01-02 15:04", s, time.UTC)
	if err != nil {
		panic(err)
	}
	return t
}

func TestScheduleValidate(t *testing.T) {
	cases := []struct {
		name string
		s    Schedule
		ok   bool
	}{
		{"manual", Schedule{Type: ScheduleManual}, true},
		{"interval", Schedule{Type: ScheduleInterval, Every: 60}, true},
		{"interval too short", Schedule{Type: ScheduleInterval, Every: 1}, false},
		{"interval too long", Schedule{Type: ScheduleInterval, Every: MaxInterval + 1}, false},
		{"daily", Schedule{Type: ScheduleDaily, At: "02:30"}, true},
		{"daily bad time", Schedule{Type: ScheduleDaily, At: "24:00"}, false},
		{"daily one digit minute", Schedule{Type: ScheduleDaily, At: "2:3"}, false},
		{"weekly", Schedule{Type: ScheduleWeekly, At: "02:30", Days: []int{1, 3}}, true},
		{"weekly no days", Schedule{Type: ScheduleWeekly, At: "02:30"}, false},
		{"weekly bad day", Schedule{Type: ScheduleWeekly, At: "02:30", Days: []int{7}}, false},
		{"cron", Schedule{Type: ScheduleCron, Cron: "*/15 1-5 * * 1-5"}, true},
		{"cron bad", Schedule{Type: ScheduleCron, Cron: "61 * * * *"}, false},
		{"window", Schedule{Type: ScheduleInterval, Every: 60, Window: &Window{From: "22:00", To: "06:00"}}, true},
		{"empty window", Schedule{Type: ScheduleInterval, Every: 60, Window: &Window{From: "22:00", To: "22:00"}}, false},
		{"unknown", Schedule{Type: "hourly"}, false},
	}
	for _, c := range cases {
		if err := c.s.Validate(); (err == nil) != c.ok {
			t.Errorf("%s: Validate = %v, want ok %v", c.name, err, c.ok)
		}
	}
}

func TestScheduleNext(t *testing.T) {
	// 2026-12-14 is a Monday
	cases := []struct {
		name string
		s    Schedule
		from string
		want string
	}{
		{"manual never", Schedule{Type: ScheduleManual}, "2026-12-14 10:00", ""},
		{"interval", Schedule{Type: ScheduleInterval, Every: 90}, "2026-12-14 10:00", "2026-12-14 11:30"},
		{"daily later today", Schedule{Type: ScheduleDaily, At: "22:00"}, "2026-12-14 10:00", "2026-12-14 22:00"},
		{"daily tomorrow", Schedule{Type: ScheduleDaily, At: "02:00"}, "2026-12-14 10:00", "2026-12-15 02:00"},
		{"daily at the exact time", Schedule{Type: ScheduleDaily, At: "10:00"}, "2026-12-14 10:00", "2026-12-15 10:00"},
		{"weekly next day", Schedule{Type: ScheduleWeekly, At: "03:00", Days: []int{3}}, "2026-12-14 10:00", "2026-12-16 03:00"},
		{"weekly next week", Schedule{Type: ScheduleWeekly, At: "03:00", Days: []int{1}}, "2026-12-14 10:00", "2026-12-21 03:00"},
		{"weekly same day later", Schedule{Type: ScheduleWeekly, At: "23:00", Days: []int{1}}, "2026-12-14 10:00", "2026-12-14 23:00"},
		{"cron every 15", Schedule{Type: ScheduleCron, Cron: "*/15 * * * *"}, "2026-12-14 10:07", "2026-12-14 10:15"},
		{"cron weekdays at 1", Schedule{Type: ScheduleCron, Cron: "0 1 * * 1-5"}, "2026-12-18 02:00", "2026-12-21 01:00"},
		{"cron first of month", Schedule{Type: ScheduleCron, Cron: "30 4 1 * *"}, "2026-12-14 10:00", "2027-01-01 04:30"},
		{"cron sunday as 7", Schedule{Type: ScheduleCron, Cron: "0 0 * * 7"}, "2026-12-14 10:00", "2026-12-20 00:00"},
		{"cron day of month or week", Schedule{Type: ScheduleCron, Cron: "0 0 15 * 3"}, "2026-12-14 10:00", "2026-12-15 00:00"},
		{"cron impossible", Schedule{Type: ScheduleCron, Cron: "0 0 30 2 *"}, "2026-12-14 10:00", ""},
	}
	for _, c := range cases {
		got := c.s.Next(at(c.from))
		want := time.Time{}
		if c.want != "" {
			want = at(c.want)
		}
		if !got.Equal(want) {
			t.Errorf("%s: Next(%s) = %v, want %v", c.name, c.from, got, want)
		}
	}
}

func TestScheduleWindow(t *testing.T) {
	night := Schedule{Type: ScheduleInterval, Every: 60, Window: &Window{From: "22:00", To: "06:00"}}
	day := Schedule{Type: ScheduleInterval, Every: 60, Window: &Window{From: "09:00", To: "17:30"}}
	cases := []struct {
		s    Schedule
		at   string
		want bool
	}{
		{night, "2026-12-14 23:00", true},
		{night, "2026-12-14 03:00", true},
		{night, "2026-12-14 06:00", false},
		{night, "2026-12-14 12:00", false},
		{day, "2026-12-14 09:00", true},
		{day, "2026-12-14 17:29", true},
		{day, "2026-12-14 17:30", false},
		{Schedule{Type: ScheduleDaily, At: "01:00"}, "2026-12-14 12:00", true},
	}
	for _, c := range cases {
		if got := c.s.InWindow(at(c.at)); got != c.want {
			t.Errorf("InWindow(%v, %s) = %v, want %v", c.s.Window, c.at, got, c.want)
		}
	}
}

func TestSchedulePeriod(t *testing.T) {
	now := at("2026-12-14 10:00")
	cases := []struct {
		s    Schedule
		want time.Duration
	}{
		{Schedule{Type: ScheduleManual}, 0},
		{Schedule{Type: ScheduleInterval, Every: 30}, 30 * time.Minute},
		{Schedule{Type: ScheduleDaily, At: "01:00"}, 24 * time.Hour},
		{Schedule{Type: ScheduleWeekly, At: "01:00", Days: []int{1, 4, 1}}, 84 * time.Hour},
		{Schedule{Type: ScheduleCron, Cron: "0 */6 * * *"}, 6 * time.Hour},
	}
	for _, c := range cases {
		if got := c.s.Period(now); got != c.want {
			t.Errorf("Period(%+v) = %v, want %v", c.s, got, c.want)
		}
	}
}

func TestParseCronErrors(t *testing.T) {
	bad := []string{"", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "5-1 * * * *", "*/0 * * * *", "a * * * *"}
	for _, expr := range bad {
		if _, err := ParseCron(expr); err == nil {
			t.Errorf("ParseCron(%q) accepted a bad expression", expr)
		}
	}
}
