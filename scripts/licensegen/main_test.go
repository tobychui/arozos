package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"unicode/utf16"
)

func TestClassify(t *testing.T) {
	cases := []struct{ name, text, want string }{
		{"mit", "Permission is hereby granted,\nfree of charge, to any person", "MIT"},
		{"apache", "Apache License\n   Version 2.0, January 2004", "Apache-2.0"},
		{"bsd2", "Redistribution and use in source and binary forms, with or without", "BSD-2-Clause"},
		{"bsd3", "Redistribution and use in source and binary forms. Neither the name of", "BSD-3-Clause"},
		{"isc", "Permission to use for any purpose with or without fee is hereby granted", "ISC"},
		{"mpl names gpl", "Mozilla Public License Version 2.0 ... GNU General Public License, Version 2.0", "MPL-2.0"},
		{"gpl", "GNU GENERAL PUBLIC LICENSE Version 3", "GPL"},
		{"lgpl", "GNU LESSER GENERAL PUBLIC LICENSE Version 2.1", "LGPL"},
		{"unknown", "All rights reserved.", ""},
	}
	for _, c := range cases {
		if got := classify(c.text); got != c.want {
			t.Errorf("%s: classify = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestCopyrightLine(t *testing.T) {
	cases := []struct{ text, want string }{
		{"MIT\n\nCopyright (c) 2016 Someone\n", "Copyright (c) 2016 Someone"},
		{"Copyright [yyyy] [name of copyright owner]", ""},
		{" Copyright (C) 1991 Free Software Foundation, Inc.", ""},
		{"copyright staring in 2011 when the project was ported", ""},
		{"# Copyright 2014 The Authors", "Copyright 2014 The Authors"},
	}
	for _, c := range cases {
		if got := copyrightLine(c.text); got != c.want {
			t.Errorf("copyrightLine(%q) = %q, want %q", c.text, got, c.want)
		}
	}
}

func TestRequiredModules(t *testing.T) {
	gomod := "module example.com/x\n\ngo 1.26\n\nrequire (\n\tgithub.com/a/b v1.0.0\n\tgo4.org v0.1.0 // indirect\n)\n\n" +
		"require golang.org/x/sys v0.1.0\n\nreplace github.com/a/b v1.0.0 => ./b\n"
	want := []string{"github.com/a/b", "go4.org", "golang.org/x/sys"}
	if got := requiredModules(gomod); !reflect.DeepEqual(got, want) {
		t.Errorf("requiredModules = %v, want %v", got, want)
	}
}

func TestShortVersion(t *testing.T) {
	cases := map[string]string{
		"v1.2.3":                                "v1.2.3",
		"v3.0.3+incompatible":                   "v3.0.3",
		"v0.0.0-20180221191011-83c6a9932646":    "83c6a9932646",
		"v0.23.1-0.20260525063928-ec3a9bd99456": "ec3a9bd99456",
	}
	for in, want := range cases {
		if got := shortVersion(in); got != want {
			t.Errorf("shortVersion(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestIsLicenseFile(t *testing.T) {
	cases := map[string]bool{
		"LICENSE": true, "LICENCE.md": true, "COPYING": true, "NOTICE": true, "LICENSE-APACHE": true,
		"UNLICENSE": true, "license.go": false, "PATENTS": false, "README.md": false,
	}
	for name, want := range cases {
		if got := isLicenseFile(name); got != want {
			t.Errorf("isLicenseFile(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestMergeFonts(t *testing.T) {
	got := merge([]Component{
		{Name: "Lato", Category: "font", UsedBy: []string{"Desktop"}},
		{Name: "Lato", Category: "web"},
		{Name: "Lato", Category: "font", UsedBy: []string{"Office", "Desktop"}},
	})
	if len(got) != 2 || !reflect.DeepEqual(got[0].UsedBy, []string{"Desktop", "Office"}) {
		t.Errorf("merge = %+v", got)
	}
}

func TestManualComponents(t *testing.T) {
	src, here := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(here, "texts"), 0755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(here, "texts", "MIT.txt"), []byte("MIT\n{{copyright}}"), 0644); err != nil {
		t.Fatalf("write: %v", err)
	}
	texts := map[string]string{}
	got, err := manualComponents([]Component{{Name: "a", Category: "web", License: "MIT", Copyright: "(c) me"}}, src, here, texts)
	if err != nil {
		t.Fatalf("manualComponents: %v", err)
	}
	if texts[got[0].Texts[0]] != "MIT\n(c) me" {
		t.Errorf("text = %q", texts[got[0].Texts[0]])
	}
	bad := []Component{
		{Name: "no category", License: "MIT", Copyright: "x"},
		{Name: "no copyright", Category: "web", License: "MIT"},
		{Name: "no template", Category: "web", License: "Nope"},
		{Name: "missing file", Category: "web", License: "MIT", Files: []string{"gone"}},
	}
	for _, c := range bad {
		if _, err := manualComponents([]Component{c}, src, here, texts); err == nil {
			t.Errorf("%s: no error", c.Name)
		}
	}
}

// nameTableFont builds the smallest font the reader understands.
func nameTableFont(family string) []byte {
	be := binary.BigEndian
	units := utf16.Encode([]rune(family))
	table := make([]byte, 18+len(units)*2)
	be.PutUint16(table[2:], 1)
	be.PutUint16(table[4:], 18)
	be.PutUint16(table[6:], 3)
	be.PutUint16(table[10:], 0x409)
	be.PutUint16(table[12:], 1)
	be.PutUint16(table[14:], uint16(len(units)*2))
	for i, u := range units {
		be.PutUint16(table[18+i*2:], u)
	}
	font := make([]byte, 28)
	be.PutUint16(font[4:], 1)
	copy(font[12:], "name")
	be.PutUint32(font[20:], 28)
	be.PutUint32(font[24:], uint32(len(table)))
	return append(font, table...)
}

func TestParseFontNames(t *testing.T) {
	font := nameTableFont("Test Sans")
	names, err := parseFontNames(font)
	if err != nil || names[1] != "Test Sans" {
		t.Fatalf("parseFontNames = %v, %v", names, err)
	}
	// A truncated or damaged font must fail, never panic.
	for i := 0; i < len(font); i++ {
		parseFontNames(font[:i])
		damaged := append([]byte{}, font...)
		damaged[i] = 0xff
		parseFontNames(damaged)
	}
}
