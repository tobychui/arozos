// Package macinfo reads the hardware of a Mac: the IOKit registry, in which
// macOS keeps every device, and the few things the registry does not tell.
// Readers take a Host instead of calling macOS, so they build on every
// platform and their tests run on every platform with a Fake.
//
// The frameworks are called through purego: no CGO, no helper programs, no
// administrator rights, and nothing is ever changed.
package macinfo

import (
	"encoding/binary"
	"slices"
	"strings"
)

// Host is a Mac
type Host interface {
	//Services lists the registry entries of a class or one derived from it,
	//with the wanted properties only: some entries have very big ones
	Services(class string, keys ...string) []Entry
	//Parent returns the entry right above another one
	Parent(e Entry, keys ...string) (Entry, bool)
	//At returns the entry at a path, e.g. IODeviceTree:/chosen
	At(path string, keys ...string) (Entry, bool)
	//NetworkNames maps the interfaces macOS shows, such as en0, to the names
	//it gives them, such as Wi-Fi
	NetworkNames() map[string]string
	AudioDevices() []AudioDevice
	Mounts() []Mount
	//Text and Number read a sysctl, "" and 0 when there is none
	Text(name string) string
	Number(name string) uint64
}

// Entry is one entry of the IOKit registry
type Entry struct {
	ID    uint64 //until it is removed; a device plugged in again gets another
	Path  string //in the service plane, e.g. IOService:/AppleARMPE/...
	Class string
	Name  string
	//Props has string, int64, float64, bool, []byte, []any and map[string]any
	Props map[string]any
}

// AudioDevice is something macOS can play or record with
type AudioDevice struct {
	Name, Maker, UID string
	Transport        string //four letters, e.g. bltn for built in
}

// Mount is a mounted file system on a local device
type Mount struct {
	Device     string //e.g. disk3s1
	Point      string
	Type       string
	Size, Free uint64
}

// Up returns the path of what is above a path, "" at the top. Names may have
// a slash in them, so not every path it returns is that of an entry.
func Up(path string) string {
	at := strings.LastIndexByte(path, '/')
	if at < 0 || strings.HasSuffix(path[:at], ":") {
		return ""
	}
	return path[:at]
}

// Text returns a string property, also one stored as bytes
func (e Entry) Text(key string) string {
	var s string
	switch v := e.Props[key].(type) {
	case string:
		s = v
	case []byte:
		s, _, _ = strings.Cut(string(v), "\x00")
	}
	return strings.TrimSpace(strings.ToValidUTF8(s, ""))
}

// Uint returns a number property, also one stored as little endian bytes, the
// way the device tree does
func (e Entry) Uint(key string) (uint64, bool) {
	switch v := e.Props[key].(type) {
	case int64:
		return uint64(v), true
	case []byte:
		if len(v) == 0 || len(v) > 8 {
			return 0, false
		}
		var b [8]byte
		copy(b[:], v)
		return binary.LittleEndian.Uint64(b[:]), true
	}
	return 0, false
}

// Is tells if a property is set to yes
func (e Entry) Is(key string) bool {
	v, _ := e.Props[key].(bool)
	return v
}

// Bytes returns a property made of bytes
func (e Entry) Bytes(key string) []byte {
	v, _ := e.Props[key].([]byte)
	return v
}

// Dict returns a property that has properties of its own
func (e Entry) Dict(key string) Entry {
	v, _ := e.Props[key].(map[string]any)
	return Entry{Props: v}
}

// List returns the strings in a list property
func (e Entry) List(key string) []string {
	var out []string
	list, _ := e.Props[key].([]any)
	for _, v := range list {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// FakeEntry is an entry of a Fake and the classes its own is derived from
type FakeEntry struct {
	Entry
	Bases []string
}

// Fake is a Mac in memory for tests
type Fake struct {
	Entries []FakeEntry //of the service plane and the device tree
	Nets    map[string]string
	Audio   []AudioDevice
	Mounted []Mount
	Texts   map[string]string
	Numbers map[string]uint64
}

// only leaves out what was not asked for, as the real host does
func (e FakeEntry) only(keys []string) Entry {
	out := e.Entry
	out.Props = map[string]any{}
	for _, k := range keys {
		if v, ok := e.Props[k]; ok {
			out.Props[k] = v
		}
	}
	return out
}

func (f *Fake) Services(class string, keys ...string) []Entry {
	var out []Entry
	for _, e := range f.Entries {
		if e.Class == class || slices.Contains(e.Bases, class) {
			out = append(out, e.only(keys))
		}
	}
	return out
}

func (f *Fake) Parent(e Entry, keys ...string) (Entry, bool) {
	for at := Up(e.Path); at != ""; at = Up(at) {
		if up, ok := f.At(at, keys...); ok {
			return up, true
		}
	}
	return Entry{}, false
}

func (f *Fake) At(path string, keys ...string) (Entry, bool) {
	for _, e := range f.Entries {
		if e.Path == path {
			return e.only(keys), true
		}
	}
	return Entry{}, false
}

func (f *Fake) NetworkNames() map[string]string { return f.Nets }
func (f *Fake) AudioDevices() []AudioDevice     { return f.Audio }
func (f *Fake) Mounts() []Mount                 { return f.Mounted }
func (f *Fake) Text(name string) string         { return f.Texts[name] }
func (f *Fake) Number(name string) uint64       { return f.Numbers[name] }
