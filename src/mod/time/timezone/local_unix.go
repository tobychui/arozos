//go:build !windows

package timezone

import (
	"os"
	"path/filepath"
)

// Local returns the name of the time zone of this host, like Asia/Hong_Kong, or
// "" when it cannot be told
func Local() string {
	return localName(os.Getenv("TZ"), "/etc/localtime", "/etc/timezone") // arozos-lint-ignore: where every Unix keeps its time zone; build-tagged file, and a missing one is fine
}

// localName looks at the TZ variable, at what the localtime link points to and
// at the name some systems keep in a file
func localName(variable string, link string, nameFile string) string {
	if name := zoneName(variable); name != "" {
		return name
	}
	if target, err := filepath.EvalSymlinks(link); err == nil {
		if name := zoneOfPath(target); name != "" {
			return name
		}
	}
	content, _ := os.ReadFile(nameFile)
	return zoneName(string(content))
}
