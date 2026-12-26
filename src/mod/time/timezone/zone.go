package timezone

import (
	"path/filepath"
	"regexp"
	"strings"
)

var zoneRegex = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$`)

// zoneName returns name if it can be a time zone. Windows lists several names
// for some zones, of which the first is taken
func zoneName(name string) string {
	fields := strings.Fields(strings.TrimPrefix(strings.TrimSpace(name), ":"))
	if len(fields) == 0 || !zoneRegex.MatchString(fields[0]) {
		return ""
	}
	return fields[0]
}

// zoneOfPath returns the time zone a file of the zone database is for
func zoneOfPath(file string) string {
	_, name, found := strings.Cut(filepath.ToSlash(file), "zoneinfo/")
	if !found {
		return ""
	}
	return zoneName(name)
}
