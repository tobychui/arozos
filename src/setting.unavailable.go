package main

/*
	setting.unavailable.go

	Settings pages whose feature this host cannot run (no Docker, no mdadm,
	no WiFi adapter, not root, ...) are still listed in System Settings. They
	show greyed out and open read only, under a notice that says why the page
	is off and what to install. The explanations live here, one function per
	feature, so the wording stays in one place.

	Pages an administrator turned off with a start parameter (-enable_docker,
	-enable_hwman, ...) stay hidden: that was a choice, not a missing part.

	Code is the key the shell translates under unavailable/<code>/reason and
	unavailable/<code>/fix (src/system/locale/system_settings.json). A new
	code needs both keys there; Reason and Fix are the English fallback.
*/

import (
	"errors"
	"strings"

	"imuslab.com/arozos/mod/disk/raid"
	"imuslab.com/arozos/mod/docker"
)

const (
	dockerEngineGuide  = "https://docs.docker.com/engine/install/"
	dockerDesktopGuide = "https://docs.docker.com/desktop/"
	smartmontoolsSite  = "https://www.smartmontools.org/wiki/Download"
	launcherProject    = "https://github.com/aroz-online/launcher"
)

// dockerUnavailable explains a failed docker.NewDockerManager
func dockerUnavailable(goos string, err error) settingUnavailable {
	if errors.Is(err, docker.ErrDaemonUnreachable) {
		if goos == "darwin" {
			//With an engine app installed the pages stay on and can start it
			return settingUnavailable{
				Code:    "docker_no_engine_mac",
				Reason:  "The docker command is installed, but this Mac has no Docker engine that ArozOS can reach.",
				Fix:     "Install Docker Desktop, OrbStack or Colima, start it as the user ArozOS runs as, then restart ArozOS.",
				Command: "brew install colima docker-compose && colima start",
				Link:    dockerDesktopGuide,
			}
		}
		if goos == "windows" {
			return settingUnavailable{
				Code:   "docker_stopped_desktop",
				Reason: "Docker is installed, but ArozOS cannot reach the Docker engine.",
				Fix:    "Start Docker Desktop, then restart ArozOS.",
			}
		}
		return settingUnavailable{
			Code:    "docker_stopped",
			Reason:  "Docker is installed, but ArozOS cannot reach the Docker daemon.",
			Fix:     "Start the daemon and run ArozOS as root or as a member of the docker group, then restart ArozOS.",
			Command: "sudo systemctl enable --now docker",
		}
	}
	if goos == "darwin" {
		return settingUnavailable{
			Code:    "docker_missing_mac",
			Reason:  "Docker is not installed on this Mac.",
			Fix:     "Install Docker Desktop, OrbStack or Colima, start it as the user ArozOS runs as, then restart ArozOS.",
			Command: "brew install colima docker docker-compose && colima start",
			Link:    dockerDesktopGuide,
		}
	}
	if goos == "windows" {
		return settingUnavailable{
			Code:   "docker_missing_desktop",
			Reason: "Docker is not installed on this host.",
			Fix:    "Install and start Docker Desktop, then restart ArozOS.",
			Link:   dockerDesktopGuide,
		}
	}
	return settingUnavailable{
		Code:    "docker_missing",
		Reason:  "Docker is not installed on this host.",
		Fix:     "Install Docker Engine, then restart ArozOS.",
		Command: "sudo apt install docker.io",
		Link:    dockerEngineGuide,
	}
}

// raidUnavailable explains why RAID cannot be managed. err is the error of
// raid.NewRaidManager, nil when mdadm is there but ArozOS is not root.
func raidUnavailable(err error) settingUnavailable {
	switch {
	case errors.Is(err, raid.ErrUnsupportedPlatform):
		return settingUnavailable{
			Code:   "raid_platform",
			Reason: "RAID management uses Linux software RAID (mdadm), which this operating system does not have.",
			Fix:    "Run ArozOS on a Linux host to manage RAID arrays.",
		}
	case err != nil:
		return settingUnavailable{
			Code:    "raid_mdadm",
			Reason:  "mdadm, the Linux software RAID tool, is not installed on this host.",
			Fix:     "Install mdadm, then restart ArozOS.",
			Command: "sudo apt install mdadm",
		}
	default:
		return settingUnavailable{
			Code:   "raid_root",
			Reason: "Managing RAID arrays needs ArozOS to run as root.",
			Fix:    "Start ArozOS with sudo, or as a service that runs as root.",
		}
	}
}

// smartUnavailable explains why disk health (SMART) cannot be read. err is
// the error of smart.NewSmartListener or smart.CheckAvailable, nil when
// smartctl is there but ArozOS is not root.
func smartUnavailable(goos string, err error) settingUnavailable {
	if err == nil {
		return settingUnavailable{
			Code:   "smart_root",
			Reason: "Reading disk health (SMART) needs ArozOS to run as root.",
			Fix:    "Start ArozOS with sudo, or as a service that runs as root.",
		}
	}
	why := settingUnavailable{
		Code:   "smart_missing",
		Reason: "smartctl, the disk health tool, was not found on this host.",
		Fix:    "Install smartmontools, then restart ArozOS.",
		Link:   smartmontoolsSite,
	}
	switch goos {
	case "linux":
		why.Command = "sudo apt install smartmontools"
	case "darwin":
		why.Command = "brew install smartmontools"
	case "freebsd":
		why.Command = "sudo pkg install smartmontools"
	}
	return why
}

// wifiUnavailable decides whether the WiFi pages can work, from the
// wireless interfaces found and, on Linux, whether iw (which lists and scans
// them) is installed. It returns false when they can.
func wifiUnavailable(goos string, iwMissing bool, interfaces []string) (settingUnavailable, bool) {
	if goos == "linux" && iwMissing {
		return settingUnavailable{
			Code:    "wifi_iw",
			Reason:  "ArozOS finds WiFi adapters with iw, which is not installed on this host.",
			Fix:     "Install iw, then restart ArozOS.",
			Command: "sudo apt install iw",
		}, true
	}
	for _, name := range interfaces {
		if strings.TrimSpace(name) != "" {
			return settingUnavailable{}, false
		}
	}
	if goos == "linux" || goos == "windows" {
		return settingUnavailable{
			Code:   "wifi_none",
			Reason: "No wireless network adapter was found on this host.",
			Fix:    "Connect a WiFi adapter, then restart ArozOS.",
		}, true
	}
	return settingUnavailable{
		Code:   "wifi_platform",
		Reason: "ArozOS cannot manage WiFi on this operating system.",
		Fix:    "Use the host's own network settings, or run ArozOS on Linux or Windows.",
	}, true
}

// updatesUnavailable explains why updates cannot be installed from the page
func updatesUnavailable() settingUnavailable {
	return settingUnavailable{
		Code:   "updates_launcher",
		Reason: "ArozOS was not started by the ArozOS launcher, which installs updates.",
		Fix:    "Start ArozOS through the launcher to update it from this page.",
		Link:   launcherProject,
	}
}
