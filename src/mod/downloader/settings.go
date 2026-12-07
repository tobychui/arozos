package downloader

import (
	"encoding/json"
	"strings"
)

// UserSettings are the download preferences of one user.
type UserSettings struct {
	Folder      string  `json:"folder"`      //Default destination folder
	MaxActive   int     `json:"maxActive"`   //Downloads running at the same time
	Connections int     `json:"connections"` //Connections per web download
	SpeedLimit  int64   `json:"speedLimit"`  //Bytes per second over all web / FTP / SFTP downloads, 0 = no limit
	AutoRetry   int     `json:"autoRetry"`   //Automatic retries after a network error
	Conflict    string  `json:"conflict"`    //ConflictRename or ConflictOverwrite
	SeedRatio   float64 `json:"seedRatio"`   //Upload / download ratio torrents seed to, MinSeedRatio to 100
	SeedHours   float64 `json:"seedHours"`   //Longest seeding time, 0 = no time limit
	NoSeed      bool    `json:"noSeed"`      //Stop torrents once downloaded instead of seeding
	Notify      bool    `json:"notify"`      //Send a notification when a download finishes or fails
}

// MinSeedRatio is the lowest seed ratio; turning seeding off is NoSeed.
const MinSeedRatio = 0.1

// Seeds reports whether finished torrents seed, which is unless the user
// turned seeding off.
func (s UserSettings) Seeds() bool {
	return !s.NoSeed
}

// ServerSettings are the administrator's limits for the whole server.
type ServerSettings struct {
	MaxActive       int   `json:"maxActive"`       //Downloads running at the same time over all users, 0 = no limit
	MaxConnections  int   `json:"maxConnections"`  //Highest connection count a user may pick
	MaxDownloadRate int64 `json:"maxDownloadRate"` //Bytes per second over everything, 0 = no limit
	MaxUploadRate   int64 `json:"maxUploadRate"`   //Torrent upload, bytes per second, 0 = no limit
	TorrentEnabled  bool  `json:"torrentEnabled"`  //Allow magnet links and .torrent files
	TorrentPort     int   `json:"torrentPort"`     //Listening port for incoming peers
	TorrentUPnP     bool  `json:"torrentUpnp"`     //Ask the router to forward the port
	TorrentLAN      bool  `json:"torrentLan"`      //Let trackers and web seeds be on the local network
}

const (
	maxUserActive      = 20
	maxConnectionLimit = 32
	defaultTorrentPort = 46881
)

// DefaultUserSettings are the settings of a user who never saved any.
func DefaultUserSettings() UserSettings {
	return UserSettings{
		Folder:      "user:/Download/",
		MaxActive:   3,
		Connections: 8,
		AutoRetry:   3,
		Conflict:    ConflictRename,
		SeedRatio:   1,
		SeedHours:   24,
		Notify:      true,
	}
}

// DefaultServerSettings are the server limits before an admin changes them.
func DefaultServerSettings() ServerSettings {
	return ServerSettings{
		MaxActive:      10,
		MaxConnections: 16,
		TorrentEnabled: true,
		TorrentPort:    defaultTorrentPort,
		TorrentUPnP:    true,
	}
}

// clean puts every value of s in its allowed range.
func (s UserSettings) clean() UserSettings {
	d := DefaultUserSettings()
	s.Folder = strings.TrimSpace(s.Folder)
	if s.Folder == "" || !strings.Contains(s.Folder, ":/") {
		s.Folder = d.Folder
	}
	if !strings.HasSuffix(s.Folder, "/") {
		s.Folder += "/"
	}
	s.MaxActive = clampInt(s.MaxActive, 1, maxUserActive, d.MaxActive)
	s.Connections = clampInt(s.Connections, 1, maxConnectionLimit, d.Connections)
	if s.SpeedLimit < 0 {
		s.SpeedLimit = 0
	}
	s.AutoRetry = clampInt(s.AutoRetry, 0, 10, d.AutoRetry)
	if s.Conflict != ConflictOverwrite {
		s.Conflict = ConflictRename
	}
	if s.SeedRatio < 0 || s.SeedRatio > 100 {
		s.SeedRatio = d.SeedRatio
	} else if s.SeedRatio < MinSeedRatio {
		s.SeedRatio = MinSeedRatio
	}
	if s.SeedHours < 0 || s.SeedHours > 24*365 {
		s.SeedHours = d.SeedHours
	}
	return s
}

// clean puts every value of s in its allowed range.
func (s ServerSettings) clean() ServerSettings {
	d := DefaultServerSettings()
	if s.MaxActive < 0 || s.MaxActive > 1000 {
		s.MaxActive = d.MaxActive
	}
	s.MaxConnections = clampInt(s.MaxConnections, 1, maxConnectionLimit, d.MaxConnections)
	if s.MaxDownloadRate < 0 {
		s.MaxDownloadRate = 0
	}
	if s.MaxUploadRate < 0 {
		s.MaxUploadRate = 0
	}
	if s.TorrentPort < 1024 || s.TorrentPort > 65535 {
		s.TorrentPort = d.TorrentPort
	}
	return s
}

func clampInt(v, min, max, def int) int {
	if v == 0 {
		return def
	}
	if v < min {
		return min
	}
	if v > max {
		return max
	}
	return v
}

// settingsFile is settings.json
type settingsFile struct {
	Server ServerSettings             `json:"server"`
	Users  map[string]json.RawMessage `json:"users"`
}

// decodeUserSettings reads saved settings over the defaults, so a field
// added later starts at its default.
func decodeUserSettings(raw json.RawMessage) UserSettings {
	s := DefaultUserSettings()
	if len(raw) > 0 {
		json.Unmarshal(raw, &s)
	}
	return s.clean()
}
