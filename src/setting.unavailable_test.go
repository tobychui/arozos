package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/disk/raid"
	"imuslab.com/arozos/mod/disk/smart"
	"imuslab.com/arozos/mod/docker"
)

func TestDockerUnavailable(t *testing.T) {
	tests := []struct {
		name        string
		goos        string
		err         error
		wantCode    string
		wantCommand bool
		wantLink    bool
	}{
		{"linux without docker", "linux", docker.ErrDockerNotInstalled, "docker_missing", true, true},
		{"windows without docker", "windows", docker.ErrDockerNotInstalled, "docker_missing_desktop", false, true},
		{"mac without docker", "darwin", docker.ErrDockerNotInstalled, "docker_missing_mac", true, true},
		{"mac without an engine", "darwin", fmt.Errorf("%w: refused", docker.ErrDaemonUnreachable), "docker_no_engine_mac", true, true},
		{"linux daemon stopped", "linux", fmt.Errorf("%w: refused", docker.ErrDaemonUnreachable), "docker_stopped", true, false},
		{"windows engine stopped", "windows", fmt.Errorf("%w: refused", docker.ErrDaemonUnreachable), "docker_stopped_desktop", false, false},
		{"unknown error reads as missing", "linux", errors.New("odd"), "docker_missing", true, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := dockerUnavailable(tt.goos, tt.err)
			if got.Code != tt.wantCode {
				t.Errorf("Code = %q, want %q", got.Code, tt.wantCode)
			}
			if (got.Command != "") != tt.wantCommand {
				t.Errorf("Command = %q, want present %v", got.Command, tt.wantCommand)
			}
			if (got.Link != "") != tt.wantLink {
				t.Errorf("Link = %q, want present %v", got.Link, tt.wantLink)
			}
		})
	}
}

func TestRaidUnavailable(t *testing.T) {
	tests := []struct {
		name     string
		err      error
		wantCode string
		wantCmd  string
	}{
		{"not linux", raid.ErrUnsupportedPlatform, "raid_platform", ""},
		{"no mdadm", raid.ErrMdadmNotInstalled, "raid_mdadm", "sudo apt install mdadm"},
		{"not root", nil, "raid_root", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := raidUnavailable(tt.err)
			if got.Code != tt.wantCode || got.Command != tt.wantCmd {
				t.Errorf("got %q / %q, want %q / %q", got.Code, got.Command, tt.wantCode, tt.wantCmd)
			}
		})
	}
}

func TestSmartUnavailable(t *testing.T) {
	tests := []struct {
		name     string
		goos     string
		err      error
		wantCode string
		wantCmd  string
	}{
		{"linux without smartctl", "linux", smart.ErrSmartctlNotFound, "smart_missing", "sudo apt install smartmontools"},
		{"mac without smartctl", "darwin", smart.ErrUnsupportedPlatform, "smart_missing", "brew install smartmontools"},
		{"windows without smartctl", "windows", smart.ErrSmartctlNotFound, "smart_missing", ""},
		{"not root", "linux", nil, "smart_root", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := smartUnavailable(tt.goos, tt.err)
			if got.Code != tt.wantCode || got.Command != tt.wantCmd {
				t.Errorf("got %q / %q, want %q / %q", got.Code, got.Command, tt.wantCode, tt.wantCmd)
			}
		})
	}
}

func TestWifiUnavailable(t *testing.T) {
	tests := []struct {
		name       string
		goos       string
		iwMissing  bool
		interfaces []string
		wantOff    bool
		wantCode   string
	}{
		{"linux with an adapter", "linux", false, []string{"wlan0"}, false, ""},
		{"linux without iw", "linux", true, nil, true, "wifi_iw"},
		{"linux with no adapter", "linux", false, []string{""}, true, "wifi_none"},
		{"windows with an adapter", "windows", false, []string{"Wi-Fi"}, false, ""},
		{"windows with no adapter", "windows", false, nil, true, "wifi_none"},
		{"iw only matters on linux", "windows", true, []string{"Wi-Fi"}, false, ""},
		{"mac", "darwin", false, nil, true, "wifi_platform"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, off := wifiUnavailable(tt.goos, tt.iwMissing, tt.interfaces)
			if off != tt.wantOff || got.Code != tt.wantCode {
				t.Errorf("got %v %q, want %v %q", off, got.Code, tt.wantOff, tt.wantCode)
			}
		})
	}
}

// allUnavailableReasons returns every explanation the server can send
func allUnavailableReasons() []settingUnavailable {
	reasons := []settingUnavailable{updatesUnavailable()}
	for _, goos := range []string{"linux", "windows", "darwin", "freebsd"} {
		for _, err := range []error{docker.ErrDockerNotInstalled, docker.ErrDaemonUnreachable} {
			reasons = append(reasons, dockerUnavailable(goos, err))
		}
		for _, err := range []error{smart.ErrSmartctlNotFound, nil} {
			reasons = append(reasons, smartUnavailable(goos, err))
		}
		for _, iwMissing := range []bool{true, false} {
			if why, off := wifiUnavailable(goos, iwMissing, nil); off {
				reasons = append(reasons, why)
			}
		}
	}
	for _, err := range []error{raid.ErrUnsupportedPlatform, raid.ErrMdadmNotInstalled, nil} {
		reasons = append(reasons, raidUnavailable(err))
	}
	return reasons
}

// TestUnavailableReasonsAreComplete checks that every explanation has its
// English text and is translated in every language of the shell's locale file
func TestUnavailableReasonsAreComplete(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("system", "locale", "system_settings.json"))
	if err != nil {
		t.Fatalf("read locale file: %v", err)
	}
	var locale struct {
		Keys map[string]struct {
			Strings map[string]string `json:"strings"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(raw, &locale); err != nil {
		t.Fatalf("parse locale file: %v", err)
	}

	for _, why := range allUnavailableReasons() {
		if why.Code == "" || why.Reason == "" || why.Fix == "" {
			t.Errorf("incomplete explanation: %+v", why)
			continue
		}
		if why.Link != "" && !strings.HasPrefix(why.Link, "https://") {
			t.Errorf("%s: link %q is not https", why.Code, why.Link)
		}
		for lang, block := range locale.Keys {
			if strings.HasPrefix(lang, "en") {
				continue //English comes from the server
			}
			for _, part := range []string{"reason", "fix"} {
				key := "unavailable/" + why.Code + "/" + part
				if block.Strings[key] == "" {
					t.Errorf("%s: missing %q", lang, key)
				}
			}
		}
	}
}

func TestRegisterUnavailableSetting(t *testing.T) {
	saved := settingModules
	settingModules = nil
	t.Cleanup(func() { settingModules = saved })

	if settingGroupHasPages("Container") {
		t.Fatal("empty registry reports Container pages")
	}
	registerSetting(settingModule{Name: "Host Info", Group: "Info"})
	registerUnavailableSetting(settingModule{Name: "Docker Engine", Group: "Container", RequireAdmin: true}, dockerUnavailable("linux", docker.ErrDockerNotInstalled))
	if !settingGroupHasPages("Container") {
		t.Fatal("Container group has a page but is reported empty")
	}

	tree := buildSettingTree([]settingGroup{{Name: "Host Information", Group: "Info"}, {Name: "Containers", Group: "Container"}}, listSettingModules(), true)
	js, err := json.Marshal(tree)
	if err != nil {
		t.Fatalf("marshal tree: %v", err)
	}
	var decoded []struct {
		Group   string
		Modules []map[string]json.RawMessage
	}
	if err := json.Unmarshal(js, &decoded); err != nil {
		t.Fatalf("unmarshal tree: %v", err)
	}
	if len(decoded) != 2 {
		t.Fatalf("want 2 groups, got %s", js)
	}
	if _, ok := decoded[0].Modules[0]["Unavailable"]; ok {
		t.Errorf("an available page carries Unavailable: %s", js)
	}
	var why settingUnavailable
	if err := json.Unmarshal(decoded[1].Modules[0]["Unavailable"], &why); err != nil || why.Code != "docker_missing" {
		t.Errorf("unavailable page JSON = %s (err %v)", decoded[1].Modules[0]["Unavailable"], err)
	}

	//Non-admins still lose admin pages, unavailable or not
	if tree := buildSettingTree([]settingGroup{{Group: "Container"}}, listSettingModules(), false); len(tree) != 0 {
		t.Errorf("non-admin sees an admin-only unavailable page: %+v", tree)
	}
}
