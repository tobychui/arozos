package timezone

import "testing"

func TestZoneName(t *testing.T) {
	tests := map[string]string{
		"Asia/Hong_Kong":                   "Asia/Hong_Kong",
		":Europe/Vienna\n":                 "Europe/Vienna",
		"America/Argentina/Buenos_Aires":   "America/Argentina/Buenos_Aires",
		"Etc/GMT+5":                        "Etc/GMT+5",
		"UTC":                              "UTC",
		"America/Los_Angeles America/Metl": "America/Los_Angeles",
		"":                                 "",
		"/x/y":                             "",
		"$(id)":                            "",
		"../Asia":                          "",
	}
	for name, want := range tests {
		if got := zoneName(name); got != want {
			t.Errorf("zoneName(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestZoneOfPath(t *testing.T) {
	tests := map[string]string{
		"/share/zoneinfo/Asia/Tokyo":          "Asia/Tokyo",
		"/db/timezone/zoneinfo/Europe/Berlin": "Europe/Berlin",
		"/localtime":                          "",
		"/share/zoneinfo/":                    "",
	}
	for file, want := range tests {
		if got := zoneOfPath(file); got != want {
			t.Errorf("zoneOfPath(%q) = %q, want %q", file, got, want)
		}
	}
}

func TestLocalIsAZoneOrEmpty(t *testing.T) {
	if name := Local(); name != zoneName(name) {
		t.Errorf("Local() = %q", name)
	}
}
