package timezone

import "golang.org/x/sys/windows/registry"

// Local returns the name of the time zone of this host, like Asia/Hong_Kong, or
// "" when it cannot be told
func Local() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	name, _, err := key.GetStringValue("TimeZoneKeyName")
	if err != nil {
		return ""
	}
	return zoneName(ConvertWinTZtoLinuxTZ(name))
}
