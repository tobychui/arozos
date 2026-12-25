//go:build darwin

package macinfo

import (
	"encoding/binary"
	"fmt"
	"strings"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"golang.org/x/sys/unix"
)

/*
	Calling macOS

	References of CoreFoundation and IOKit are plain numbers to Go (uintptr and
	uint32). What a function named Create or Copy returns has to be released
	here, what a Get function returns must not be. Memory of Go is handed over
	as a pointer or a slice, never as a uintptr, or it could move meanwhile.
*/

// ref is a CoreFoundation object
type ref = uintptr

type cfRange struct{ location, length int64 }

type audioAddress struct{ selector, scope, element uint32 }

var (
	cfTypeOf               func(ref) uintptr
	cfRelease              func(ref)
	cfStringType           func() uintptr
	cfNumberType           func() uintptr
	cfBooleanType          func() uintptr
	cfDataType             func() uintptr
	cfDictType             func() uintptr
	cfArrayType            func() uintptr
	cfStringCreate         func(ref, string, uint32) ref
	cfStringGetLength      func(ref) int64
	cfStringGetCString     func(ref, []byte, int64, uint32) bool
	cfNumberIsFloat        func(ref) bool
	cfNumberGetValue       func(ref, int64, unsafe.Pointer) bool
	cfBooleanGetValue      func(ref) bool
	cfDataGetLength        func(ref) int64
	cfDataGetBytes         func(ref, cfRange, []byte)
	cfDictGetCount         func(ref) int64
	cfDictGetKeysAndValues func(ref, []ref, []ref)
	cfArrayGetCount        func(ref) int64
	cfArrayGetValue        func(ref, int64) ref

	ioServiceMatching  func(string) ref
	ioIDMatching       func(uint64) ref
	ioMatchingServices func(uint32, ref, *uint32) int32
	ioMatchingService  func(uint32, ref) uint32
	ioIteratorNext     func(uint32) uint32
	ioObjectRelease    func(uint32) int32
	ioObjectGetClass   func(uint32, []byte) int32
	ioEntryFromPath    func(uint32, string) uint32
	ioEntryGetName     func(uint32, []byte) int32
	ioEntryGetID       func(uint32, *uint64) int32
	ioEntryCopyPath    func(uint32, string) ref
	ioEntryGetParent   func(uint32, string, *uint32) int32
	ioEntryProperty    func(uint32, ref, ref, uint32) ref

	scInterfaces    func() ref
	scInterfaceBSD  func(ref) ref
	scInterfaceName func(ref) ref

	audioSize func(uint32, *audioAddress, uint32, uintptr, *uint32) int32
	audioData func(uint32, *audioAddress, uint32, uintptr, *uint32, unsafe.Pointer) int32
)

const (
	cfUTF8        = 0x08000100
	cfNumberInt64 = 4
	cfNumberFloat = 13 //kCFNumberDoubleType

	servicePlane = "IOService"

	maxData  = 1 << 20 //the most that is read of one property
	maxDepth = 8       //of dictionaries in dictionaries
)

// load finds the functions once; the libraries stay loaded
var load = sync.OnceValue(func() error {
	for _, framework := range []struct {
		name      string
		functions map[string]any
	}{
		{"CoreFoundation", map[string]any{
			"CFGetTypeID": &cfTypeOf, "CFRelease": &cfRelease, "CFStringGetTypeID": &cfStringType, "CFNumberGetTypeID": &cfNumberType,
			"CFBooleanGetTypeID": &cfBooleanType, "CFDataGetTypeID": &cfDataType, "CFDictionaryGetTypeID": &cfDictType, "CFArrayGetTypeID": &cfArrayType,
			"CFStringCreateWithCString": &cfStringCreate, "CFStringGetLength": &cfStringGetLength, "CFStringGetCString": &cfStringGetCString,
			"CFNumberIsFloatType": &cfNumberIsFloat, "CFNumberGetValue": &cfNumberGetValue, "CFBooleanGetValue": &cfBooleanGetValue,
			"CFDataGetLength": &cfDataGetLength, "CFDataGetBytes": &cfDataGetBytes, "CFDictionaryGetCount": &cfDictGetCount,
			"CFDictionaryGetKeysAndValues": &cfDictGetKeysAndValues, "CFArrayGetCount": &cfArrayGetCount, "CFArrayGetValueAtIndex": &cfArrayGetValue,
		}},
		{"IOKit", map[string]any{
			"IOServiceMatching": &ioServiceMatching, "IORegistryEntryIDMatching": &ioIDMatching, "IOServiceGetMatchingServices": &ioMatchingServices,
			"IOServiceGetMatchingService": &ioMatchingService, "IOIteratorNext": &ioIteratorNext, "IOObjectRelease": &ioObjectRelease,
			"IOObjectGetClass": &ioObjectGetClass, "IORegistryEntryFromPath": &ioEntryFromPath, "IORegistryEntryGetName": &ioEntryGetName,
			"IORegistryEntryGetRegistryEntryID": &ioEntryGetID, "IORegistryEntryCopyPath": &ioEntryCopyPath,
			"IORegistryEntryGetParentEntry": &ioEntryGetParent, "IORegistryEntryCreateCFProperty": &ioEntryProperty,
		}},
		{"SystemConfiguration", map[string]any{
			"SCNetworkInterfaceCopyAll": &scInterfaces, "SCNetworkInterfaceGetBSDName": &scInterfaceBSD,
			"SCNetworkInterfaceGetLocalizedDisplayName": &scInterfaceName,
		}},
		{"CoreAudio", map[string]any{"AudioObjectGetPropertyDataSize": &audioSize, "AudioObjectGetPropertyData": &audioData}},
	} {
		lib, err := purego.Dlopen("/System/Library/Frameworks/"+framework.name+".framework/"+framework.name, purego.RTLD_LAZY|purego.RTLD_GLOBAL)
		if err != nil {
			return fmt.Errorf("macinfo: %w", err)
		}
		for name, function := range framework.functions {
			at, err := purego.Dlsym(lib, name)
			if err != nil {
				return fmt.Errorf("macinfo: %w", err)
			}
			purego.RegisterFunc(function, at)
		}
	}
	return nil
})

type host struct{}

// Open returns the Mac this runs on
func Open() (Host, error) {
	if err := load(); err != nil {
		return nil, err
	}
	return host{}, nil
}

// value copies a CoreFoundation object into Go without releasing it
func value(v ref, depth int) any {
	if v == 0 || depth > maxDepth {
		return nil
	}
	switch cfTypeOf(v) {
	case cfStringType():
		buf := make([]byte, cfStringGetLength(v)*3+1) //UTF-8 needs three bytes at most for a UTF-16 unit
		if !cfStringGetCString(v, buf, int64(len(buf)), cfUTF8) {
			return nil
		}
		return unix.ByteSliceToString(buf)
	case cfNumberType():
		if cfNumberIsFloat(v) {
			var f float64
			cfNumberGetValue(v, cfNumberFloat, unsafe.Pointer(&f))
			return f
		}
		var n int64
		cfNumberGetValue(v, cfNumberInt64, unsafe.Pointer(&n))
		return n
	case cfBooleanType():
		return cfBooleanGetValue(v)
	case cfDataType():
		n := min(cfDataGetLength(v), maxData)
		b := make([]byte, max(n, 0))
		if n > 0 {
			cfDataGetBytes(v, cfRange{0, n}, b)
		}
		return b
	case cfDictType():
		n := cfDictGetCount(v)
		out := make(map[string]any, n)
		if n <= 0 {
			return out
		}
		keys, values := make([]ref, n), make([]ref, n)
		cfDictGetKeysAndValues(v, keys, values)
		for i, k := range keys {
			if name, ok := value(k, depth+1).(string); ok {
				out[name] = value(values[i], depth+1)
			}
		}
		return out
	case cfArrayType():
		n := cfArrayGetCount(v)
		out := make([]any, 0, n)
		for i := range n {
			out = append(out, value(cfArrayGetValue(v, i), depth+1))
		}
		return out
	}
	return nil
}

func text(v ref) string {
	s, _ := value(v, 0).(string)
	return s
}

// names keeps the CoreFoundation strings of the property names. They are few
// and written in the code, so they are never released.
var names sync.Map

func nameRef(key string) ref {
	if v, ok := names.Load(key); ok {
		return v.(ref)
	}
	created := cfStringCreate(0, key, cfUTF8)
	v, loaded := names.LoadOrStore(key, created)
	if loaded && created != 0 {
		cfRelease(created)
	}
	return v.(ref)
}

func read(e uint32, keys []string) Entry {
	out := Entry{Props: make(map[string]any, len(keys))}
	var buf [128]byte //io_name_t
	if ioObjectGetClass(e, buf[:]) == 0 {
		out.Class = unix.ByteSliceToString(buf[:])
	}
	clear(buf[:])
	if ioEntryGetName(e, buf[:]) == 0 {
		out.Name = unix.ByteSliceToString(buf[:])
	}
	ioEntryGetID(e, &out.ID)
	if p := ioEntryCopyPath(e, servicePlane); p != 0 {
		out.Path = text(p)
		cfRelease(p)
	}
	for _, k := range keys {
		if v := ioEntryProperty(e, nameRef(k), 0, 0); v != 0 {
			out.Props[k] = value(v, 0)
			cfRelease(v)
		}
	}
	return out
}

func (host) Services(class string, keys ...string) []Entry {
	var list uint32
	//The call takes over the matching dictionary, so it is not released here
	if ioMatchingServices(0, ioServiceMatching(class), &list) != 0 || list == 0 {
		return nil
	}
	defer ioObjectRelease(list)
	var out []Entry
	for e := ioIteratorNext(list); e != 0; e = ioIteratorNext(list) {
		out = append(out, read(e, keys))
		ioObjectRelease(e)
	}
	return out
}

func (host) Parent(e Entry, keys ...string) (Entry, bool) {
	child := ioMatchingService(0, ioIDMatching(e.ID))
	if child == 0 {
		return Entry{}, false
	}
	defer ioObjectRelease(child)
	var up uint32
	if ioEntryGetParent(child, servicePlane, &up) != 0 || up == 0 {
		return Entry{}, false
	}
	defer ioObjectRelease(up)
	return read(up, keys), true
}

func (host) At(path string, keys ...string) (Entry, bool) {
	e := ioEntryFromPath(0, path)
	if e == 0 {
		return Entry{}, false
	}
	defer ioObjectRelease(e)
	return read(e, keys), true
}

func (host) NetworkNames() map[string]string {
	out := map[string]string{}
	list := scInterfaces()
	if list == 0 {
		return out
	}
	defer cfRelease(list)
	for i := range cfArrayGetCount(list) {
		at := cfArrayGetValue(list, i)
		if device := text(scInterfaceBSD(at)); device != "" {
			out[device] = text(scInterfaceName(at))
		}
	}
	return out
}

// The objects and properties of CoreAudio (AudioHardwareBase.h)
const (
	audioSystem       = 1
	audioDevices      = "dev#"
	audioName         = "lnam"
	audioManufacturer = "lmak"
	audioUID          = "uid "
	audioTransport    = "tran"
	audioGlobal       = "glob"
)

func fourLetters(s string) uint32 { return binary.BigEndian.Uint32([]byte(s)) }

func (host) AudioDevices() []AudioDevice {
	address := func(selector string) *audioAddress {
		return &audioAddress{selector: fourLetters(selector), scope: fourLetters(audioGlobal)}
	}
	var size uint32
	if audioSize(audioSystem, address(audioDevices), 0, 0, &size) != 0 || size < 4 {
		return nil
	}
	ids := make([]uint32, size/4)
	if audioData(audioSystem, address(audioDevices), 0, 0, &size, unsafe.Pointer(&ids[0])) != 0 {
		return nil
	}
	ids = ids[:min(int(size/4), len(ids))]
	property := func(id uint32, selector string) string {
		var v ref
		n := uint32(unsafe.Sizeof(v))
		if audioData(id, address(selector), 0, 0, &n, unsafe.Pointer(&v)) != 0 || v == 0 {
			return ""
		}
		defer cfRelease(v)
		return text(v)
	}
	var out []AudioDevice
	for _, id := range ids {
		d := AudioDevice{Name: property(id, audioName), Maker: property(id, audioManufacturer), UID: property(id, audioUID)}
		var kind uint32
		n := uint32(4)
		if audioData(id, address(audioTransport), 0, 0, &n, unsafe.Pointer(&kind)) == 0 && kind != 0 {
			d.Transport = string(binary.BigEndian.AppendUint32(nil, kind))
		}
		out = append(out, d)
	}
	return out
}

func (host) Mounts() []Mount {
	n, err := unix.Getfsstat(nil, unix.MNT_NOWAIT)
	if err != nil {
		return nil
	}
	list := make([]unix.Statfs_t, n+8) //something may be mounted meanwhile
	if n, err = unix.Getfsstat(list, unix.MNT_NOWAIT); err != nil {
		return nil
	}
	var out []Mount
	for _, m := range list[:min(n, len(list))] {
		if device, ok := strings.CutPrefix(unix.ByteSliceToString(m.Mntfromname[:]), "/dev/"); ok {
			unit := uint64(m.Bsize)
			out = append(out, Mount{Device: device, Point: unix.ByteSliceToString(m.Mntonname[:]), Type: unix.ByteSliceToString(m.Fstypename[:]),
				Size: m.Blocks * unit, Free: m.Bavail * unit})
		}
	}
	return out
}

func (host) Text(name string) string {
	v, _ := unix.Sysctl(name)
	return strings.TrimSpace(v)
}

func (host) Number(name string) uint64 {
	b, err := unix.SysctlRaw(name)
	switch {
	case err != nil:
	case len(b) == 4:
		return uint64(binary.LittleEndian.Uint32(b))
	case len(b) == 8:
		return binary.LittleEndian.Uint64(b)
	}
	return 0
}
