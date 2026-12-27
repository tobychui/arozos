package agi

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

// The Weather skill of the Agents app (web/Agents/skills/weather)

// openMeteo stands in for the three services of open-meteo.com. It writes
// down what it is asked and answers like the real ones, with a forecast that
// starts on Saturday, 26 December 2026.
type openMeteo struct {
	asked  []*url.URL
	places []obj
	named  map[string][]obj // places that are only found by this name
	noAir  bool
	gaps   bool // models without some of the values send null
}

func (o *openMeteo) fetch(options obj) (obj, error) {
	u, err := url.Parse(options["url"].(string))
	if err != nil {
		return nil, err
	}
	o.asked = append(o.asked, u)
	ok := func(body obj) (obj, error) { return obj{"ok": true, "status": 200, "body": asJSON(body)}, nil }
	switch u.Host {
	case "geocoding-api.open-meteo.com":
		if found, ok2 := o.named[u.Query().Get("name")]; ok2 {
			return ok(obj{"results": found})
		}
		if len(o.places) == 0 {
			return ok(obj{"generationtime_ms": 0.5})
		}
		return ok(obj{"results": o.places})
	case "air-quality-api.open-meteo.com":
		if o.noAir {
			return nil, errors.New("connection refused")
		}
		return ok(obj{"current": obj{"us_aqi": 87, "pm2_5": 27.7, "pm10": 38.62}})
	case "api.open-meteo.com":
		return ok(o.forecast(u.Query()))
	}
	return nil, fmt.Errorf("no such server: %s", u.Host)
}

func (o *openMeteo) forecast(q url.Values) obj {
	days := 0
	fmt.Sscan(q.Get("forecast_days"), &days)
	start := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	table := func(fields string, n int, step time.Duration, layout string) obj {
		out := obj{"time": []string{}}
		for i := 0; i < n; i++ {
			at := start.Add(time.Duration(i) * step)
			out["time"] = append(out["time"].([]string), at.Format(layout))
			for _, f := range strings.Split(fields, ",") {
				var v interface{} = float64(i) + 0.3
				switch {
				case f == "weather_code":
					v = []int{61, 3, 95}[i%3]
				case f == "sunrise":
					v = at.Format("2006-01-02") + "T06:36"
				case f == "sunset":
					v = at.Format("2006-01-02") + "T17:11"
				case strings.HasPrefix(f, "wind_direction"):
					v = 350
				case o.gaps:
					v = nil
				}
				list, _ := out[f].([]interface{})
				out[f] = append(list, v)
			}
		}
		return out
	}
	answer := obj{
		"timezone": "Asia/Taipei",
		"current": obj{"time": "2026-12-26T23:45", "temperature_2m": -0.3, "apparent_temperature": 8.0, "relative_humidity_2m": 61,
			"precipitation": 0.0, "weather_code": 3, "wind_speed_10m": 7.2, "wind_gusts_10m": 16.2, "wind_direction_10m": 35},
		"daily": table(q.Get("daily"), days, 24*time.Hour, "2006-01-02"),
	}
	if q.Get("hourly") != "" {
		answer["hourly"] = table(q.Get("hourly"), days*24, time.Hour, "2006-01-02T15:04")
	}
	return answer
}

func place(name, region, country, code string, lat, lon float64) obj {
	return obj{"id": lat*1000 + lon, "name": name, "admin1": region, "country": country, "country_code": code, "latitude": lat, "longitude": lon}
}

func (h *agentsHost) weather(o *openMeteo, args obj) string {
	h.t.Helper()
	h.fetch = o.fetch
	o.asked = nil
	r := h.skill("weather", "forecast.agi", args)
	if r["error"] != false {
		return "error: " + r["errorMsg"].(string)
	}
	return r["output"].(string)
}

func TestAgentsSkillWeather(t *testing.T) {
	h := newAgentsHost(t)
	o := &openMeteo{places: []obj{place("Taipei", "Taipei", "Taiwan or Formosa", "TW", 25.05306, 121.52639)}}
	want := `Taipei, Taiwan (time zone Asia/Taipei)

Now, Sat 2026-12-26 23:45: cloudy, 0°C, feels like 8°C, humidity 61%, wind 7 km/h from NE, gusts 16, rain 0.0 mm
Air quality: US AQI 87 (moderate), PM2.5 27.7, PM10 38.6 ug/m3

| Hour | Sky | Temp. | Rain (chance) | Wind |
|---|---|---|---|---|
| Sat 2026-12-26 23:00 | thunderstorm | 23°C | 23.3 mm (23.3%) | 23 km/h from N |
| Sun 2026-12-27 00:00 | light rain | 24°C | 24.3 mm (24.3%) | 24 km/h from N |

| Day | Sky | Low / high | Rain (chance) | Wind | UV | Sun |
|---|---|---|---|---|---|---|
| Sat 2026-12-26 | light rain | 0 / 0°C | 0.3 mm (0.3%) | 0 km/h from N, gusts 0 | 0 | 06:36 - 17:11 |
| Sun 2026-12-27 | cloudy | 1 / 1°C | 1.3 mm (1.3%) | 1 km/h from N, gusts 1 | 1 | 06:36 - 17:11 |

Weather data by Open-Meteo.com`
	got := h.weather(o, obj{"place": "Taipei", "days": 2, "hours": "2", "air": true})
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
	if len(o.asked) != 3 || o.asked[0].Query().Get("name") != "Taipei" || o.asked[0].Query().Get("language") != "en" {
		t.Fatalf("asked: %v", o.asked)
	}
	// about a kilometre is all the service gets to know
	q := o.asked[1].Query()
	if q.Get("latitude") != "25.05" || q.Get("longitude") != "121.53" || q.Get("temperature_unit") != "" {
		t.Errorf("asked: %v", o.asked[1])
	}

	// neither hours nor air unless they are asked for, and US units
	got = h.weather(o, obj{"place": "Taipei", "units": "imperial"})
	if len(o.asked) != 2 || strings.Contains(got, "| Hour |") || strings.Count(got, "\n| ") != 4 || !strings.Contains(got, "wind 7 mph") || !strings.Contains(got, "rain 0.00 in") || !strings.Contains(got, "feels like 8\u00b0F") {
		t.Errorf("asked %v, got:\n%s", o.asked, got)
	}
	if q = o.asked[1].Query(); q.Get("temperature_unit") != "fahrenheit" || q.Get("wind_speed_unit") != "mph" || q.Get("precipitation_unit") != "inch" || q.Get("hourly") != "" {
		t.Errorf("asked: %v", o.asked[1])
	}

	// limits, missing values and a service that is away
	o.gaps, o.noAir = true, true
	got = h.weather(o, obj{"place": "Taipei", "days": 99, "hours": 999, "air": "true"})
	if o.asked[1].Query().Get("forecast_days") != "16" || strings.Count(got, "\n| ") != 72+16+2 || strings.Contains(got, "NaN") || strings.Contains(got, "null") || strings.Contains(got, "undefined") || !strings.Contains(got, "Air quality: not available") {
		t.Errorf("asked %v, got:\n%.1500s", o.asked[1], got)
	}
}

func TestAgentsSkillWeatherPlaces(t *testing.T) {
	h := newAgentsHost(t)
	o := &openMeteo{places: []obj{
		place("Springfield", "Missouri", "United States", "US", 37.21533, -93.29824),
		place("Springfield", "Illinois", "United States", "US", 39.80172, -89.64371),
		place("Springfield", "Ontario", "Canada", "CA", 42.83, -80.93),
	}}
	for _, tc := range []struct{ place, first, other string }{
		{"Springfield", "Springfield, Missouri, United States (", "Other places of this name: Springfield, Illinois, United States; Springfield, Ontario, Canada\n"},
		{"Springfield, illinois", "Springfield, Illinois, United States (", ""},
		{"Springfield, CA", "Springfield, Ontario, Canada (", ""},
		{" Springfield \uff0c Ontario, Canada", "Springfield, Ontario, Canada (", ""},
		{"Springfield, Texas", "error: Error: none of the places named \"Springfield\" is in Texas. There is: Springfield, Missouri", ""},
		{"", "error: Error: place is the name of a town", ""},
		{" , ", "error: Error: place is the name of a town", ""},
	} {
		got := h.weather(o, obj{"place": tc.place})
		if !strings.HasPrefix(got, tc.first) || strings.Contains(got, "Other places") != (tc.other != "") || !strings.Contains(got, tc.other) {
			t.Errorf("%q: %.300s", tc.place, got)
		}
	}
	// a name cannot add to the address
	h.weather(o, obj{"place": "S&count=1#x", "language": "zh-tw&x=1"})
	if q := o.asked[0].Query(); q.Get("name") != "S&count=1#x" || q.Get("count") != "10" || q.Get("language") != "zh" || q.Get("x") != "" {
		t.Errorf("asked: %v", o.asked[0])
	}
	if got := h.weather(&openMeteo{}, obj{"place": "Nowhereville"}); !strings.Contains(got, `no place named "Nowhereville" was found`) {
		t.Errorf("unknown place: %s", got)
	}

	// East Asian names are tried with what the town is, the largest wins
	big := place("\u9ad8\u96c4\u5e02", "Kaohsiung", "Taiwan", "TW", 22.6, 120.3)
	big["population"] = 2700000
	village := place("\u9ad8\u96c4", "Sichuan", "China", "CN", 30, 104)
	airport := place("\u9ad8\u96c4\u6a5f\u5834", "", "Taiwan", "TW", 22.5, 120.3)
	airport["feature_code"] = "AIRP"
	named := &openMeteo{named: map[string][]obj{"\u9ad8\u96c4": {village}, "\u9ad8\u96c4\u5e02": {big, airport}, "\u53f0\u5317\u5e02": {big}, "\uc11c\uc6b8\ud2b9\ubcc4\uc2dc": {big}, "\u6771\u4eac\u90fd": {big}}}
	for name, searches := range map[string]int{"\u9ad8\u96c4": 2, "\u9ad8\u96c4\u5e02": 1, "\u81fa\u5317": 3, "\uc11c\uc6b8": 4, "\u6771\u4eac": 3} {
		got := h.weather(named, obj{"place": name})
		if !strings.HasPrefix(got, "\u9ad8\u96c4\u5e02, Kaohsiung, Taiwan (") || len(named.asked) != searches+1 || strings.Contains(got, "\u6a5f\u5834") {
			t.Errorf("%s: %d searches, %.200s", name, len(named.asked)-1, got)
		}
		if strings.Contains(got, "Sichuan") != (name == "\u9ad8\u96c4") {
			t.Errorf("%s: %.200s", name, got)
		}
	}

	// coordinates need no search
	got := h.weather(o, obj{"latitude": "0", "longitude": -0.001})
	if len(o.asked) != 1 || !strings.HasPrefix(got, "At 0.00, ") {
		t.Errorf("asked %v, got: %.200s", o.asked, got)
	}
	for _, bad := range []obj{{"latitude": 91, "longitude": 0}, {"latitude": 1, "longitude": -181}, {"latitude": "north", "longitude": 1}} {
		if got := h.weather(o, bad); !strings.HasPrefix(got, "error: Error: latitude goes from") || len(o.asked) != 0 {
			t.Errorf("%v: %s", bad, got)
		}
	}
	// what the service says is passed on
	h.fetch = func(obj) (obj, error) {
		return obj{"ok": false, "status": 429, "body": `{"error":true,"reason":"Daily API request limit exceeded."}`}, nil
	}
	if r := h.skill("weather", "forecast.agi", obj{"place": "Taipei"}); r["errorMsg"] != "Error: Open-Meteo answered with status 429: Daily API request limit exceeded." {
		t.Errorf("limit: %v", r)
	}
}
