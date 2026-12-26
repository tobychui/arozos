package macinfo

import (
	"reflect"
	"testing"
)

func TestUp(t *testing.T) {
	for in, want := range map[string]string{
		"IOService:/AppleARMPE/arm-io@1/usb@2": "IOService:/AppleARMPE/arm-io@1",
		"IOService:/AppleARMPE":                "",
		"IOService:/":                          "",
		"audio:Speaker":                        "",
		"":                                     "",
		"IOService:/a/USB 10/100 LAN@1/x":      "IOService:/a/USB 10/100 LAN@1",
	} {
		if got := Up(in); got != want {
			t.Errorf("Up(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestEntryProperties(t *testing.T) {
	e := Entry{Props: map[string]any{
		"text": " Apple ", "data text": []byte("Apple Inc.\x00\x00"), "number": int64(5), "data number": []byte{0x6b, 0x10, 0, 0}, "short": []byte{7},
		"long": make([]byte, 9), "none": []byte{}, "yes": true, "no": false, "dict": map[string]any{"inner": "x"}, "list": []any{"System", int64(1), "Data"},
	}}
	for key, want := range map[string]string{"text": "Apple", "data text": "Apple Inc.", "number": "", "missing": ""} {
		if got := e.Text(key); got != want {
			t.Errorf("Text(%s) = %q, want %q", key, got, want)
		}
	}
	for key, want := range map[string]uint64{"number": 5, "data number": 0x106b, "short": 7} {
		if got, ok := e.Uint(key); !ok || got != want {
			t.Errorf("Uint(%s) = %d, %v, want %d", key, got, ok, want)
		}
	}
	for _, key := range []string{"text", "long", "none", "missing"} {
		if got, ok := e.Uint(key); ok {
			t.Errorf("Uint(%s) = %d", key, got)
		}
	}
	if !e.Is("yes") || e.Is("no") || e.Is("text") || e.Is("missing") {
		t.Error("Is")
	}
	if e.Dict("dict").Text("inner") != "x" || e.Dict("text").Text("inner") != "" || e.Dict("missing").Dict("deeper").Is("x") {
		t.Error("Dict")
	}
	if got := e.List("list"); !reflect.DeepEqual(got, []string{"System", "Data"}) || e.List("text") != nil {
		t.Errorf("List = %v", got)
	}
	if len(e.Bytes("long")) != 9 || e.Bytes("text") != nil {
		t.Error("Bytes")
	}
}

func TestFake(t *testing.T) {
	f := &Fake{Entries: []FakeEntry{
		{Entry: Entry{ID: 1, Path: "IOService:/a", Class: "IOPCIDevice", Props: map[string]any{"x": "1", "y": "2"}}},
		{Entry: Entry{ID: 2, Path: "IOService:/a/b", Class: "AppleUSB20HubPort"}, Bases: []string{"AppleUSBHostPort"}},
	}}
	if got := f.Services("IOPCIDevice", "x", "z"); len(got) != 1 || !reflect.DeepEqual(got[0].Props, map[string]any{"x": "1"}) {
		t.Errorf("only what is asked for: %+v", got)
	}
	if got := f.Services("AppleUSBHostPort"); len(got) != 1 || got[0].ID != 2 {
		t.Errorf("derived classes: %+v", got)
	}
	up, ok := f.Parent(f.Services("AppleUSBHostPort")[0], "y")
	if !ok || up.ID != 1 || up.Text("y") != "2" {
		t.Errorf("Parent = %+v, %v", up, ok)
	}
	if _, ok := f.Parent(up); ok {
		t.Error("the top has no parent")
	}
	if _, ok := f.At("IOService:/b"); ok {
		t.Error("nothing is there")
	}
}
