package ldapserver

import (
	"bufio"
	"bytes"
	"math"
	"math/rand"
	"strings"
	"testing"
)

func TestReadElementLengths(t *testing.T) {
	tests := []struct {
		name string
		in   []byte
		ok   bool
	}{
		{"empty", nil, false},
		{"tag only", []byte{4}, false},
		{"short", []byte{4, 2, 'h', 'i'}, true},
		{"nothing inside", []byte{4, 0}, true},
		{"one too few", []byte{4, 3, 'h', 'i'}, false},
		{"long form", []byte{4, 0x81, 2, 'h', 'i'}, true},
		{"four length octets", []byte{4, 0x84, 0, 0, 0, 2, 'h', 'i'}, true},
		{"claims 4 GB", []byte{4, 0x84, 0xff, 0xff, 0xff, 0xff, 'h', 'i'}, false},
		{"claims 2 GB", []byte{4, 0x84, 0x80, 0, 0, 0, 'h', 'i'}, false},
		{"claims 2 GB less one", []byte{4, 0x84, 0x7f, 0xff, 0xff, 0xff, 'h', 'i'}, false},
		{"five length octets", []byte{4, 0x85, 0, 0, 0, 0, 2, 'h', 'i'}, false},
		{"length cut off", []byte{4, 0x82, 0}, false},
		{"indefinite", []byte{0x30, 0x80, 0, 0}, false},
		{"high tag", []byte{0x1f, 0x81, 1, 0}, false},
	}
	for _, c := range tests {
		e, rest, err := readElement(c.in)
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok = %v", c.name, err, c.ok)
		}
		if err == nil && len(rest) != 0 {
			t.Errorf("%s: %d octets left over", c.name, len(rest))
		}
		if err == nil && len(e.body) > 2 {
			t.Errorf("%s: body of %d octets", c.name, len(e.body))
		}
	}
}

func TestNumbersReadBack(t *testing.T) {
	for _, want := range []int64{0, 1, -1, 127, 128, 255, 256, -128, -129, 65535, math.MaxInt32, math.MinInt32, math.MaxInt64, math.MinInt64} {
		got, rest, err := takeInteger(number(idInteger, want), idInteger)
		if err != nil || got != want || len(rest) != 0 {
			t.Errorf("%d reads back as %d (%v)", want, got, err)
		}
	}
}

func TestLengthsReadBack(t *testing.T) {
	for _, size := range []int{0, 1, 127, 128, 255, 256, 65535, 65536, 1 << 24} {
		e, rest, err := readElement(tlv(idOctets, make([]byte, size)))
		if err != nil || len(e.body) != size || len(rest) != 0 {
			t.Errorf("%d octets read back as %d (%v)", size, len(e.body), err)
		}
	}
}

func TestReadMessageLimit(t *testing.T) {
	read := func(b []byte) error {
		_, err := readMessage(bufio.NewReader(bytes.NewReader(b)), 100)
		return err
	}
	if err := read(tlv(idSequence, make([]byte, 100))); err != nil {
		t.Errorf("a message at the limit: %v", err)
	}
	if err := read(tlv(idSequence, make([]byte, 101))); err != errTooLarge {
		t.Errorf("a message over the limit: %v", err)
	}
	if err := read([]byte{0x30, 0x84, 0xff, 0xff, 0xff, 0xff}); err != errTooLarge {
		t.Errorf("a message that claims 4 GB: %v", err)
	}
	if err := read([]byte("GET / HTTP/1.1\r\n\r\n")); err != errMalformed {
		t.Errorf("a web browser: %v", err)
	}
}

func TestParseDN(t *testing.T) {
	tests := []struct {
		in  string
		key string //"" means it has to be refused
	}{
		{"uid=alice,ou=people,dc=home", "uid=alice,ou=people,dc=home"},
		{"UID = Alice , OU=People;DC=Home", "uid=alice,ou=people,dc=home"},
		{"userid=alice,dc=home", "uid=alice,dc=home"},
		{"0.9.2342.19200300.100.1.1=alice", "uid=alice"},
		{"OID.0.9.2342.19200300.100.1.1=alice", "uid=alice"},
		{`cn=Smith\, John,dc=home`, `cn=smith\, john,dc=home`},
		{`cn=Smith\2C John,dc=home`, `cn=smith\, john,dc=home`},
		{`cn="Smith, John",dc=home`, `cn=smith\, john,dc=home`},
		{`cn=\E9\99\B3`, "cn=陳"},
		{`cn=#0403616263`, "cn=abc"},
		{"cn=b+ou=a,dc=home", "cn=b+ou=a,dc=home"},
		{"ou=a+cn=b,dc=home", "cn=b+ou=a,dc=home"},
		{`cn=trailing\ ,dc=home`, "cn=trailing,dc=home"},
		{`cn=x\,dc\=home`, `cn=x\,dc\=home`},
		{"cn=two   spaces", "cn=two spaces"},
		{"alice", ""},
		{"uid=", ""},
		{"=alice", ""},
		{"uid=alice,", ""},
		{",uid=alice", ""},
		{"uid=alice,,dc=home", ""},
		{`uid=alice\`, ""},
		{`uid=al\zice`, ""},
		{`uid="alice`, ""},
		{`uid="alice"x`, ""},
		{"uid=#zz", ""},
		{"uid=#04", ""},
		{"uid=#0484ffffffff", ""},
		{`uid=\ff`, ""},
		{"uid=a\x00b", ""},
		{"uid=" + strings.Repeat("a", maxNameLength), ""},
		{strings.Repeat("dc=a,", maxNameParts) + "dc=a", ""},
	}
	for _, c := range tests {
		dn, err := ParseDN(c.in)
		if c.key == "" {
			if err == nil {
				t.Errorf("%.40q was accepted as %.60q", c.in, dn.Key())
			}
			continue
		}
		if err != nil {
			t.Errorf("%q: %v", c.in, err)
			continue
		}
		if got := dn.Key(); got != c.key {
			t.Errorf("%q: key %q, want %q", c.in, got, c.key)
		}
	}
	if dn, err := ParseDN(""); err != nil || len(dn) != 0 {
		t.Errorf("the empty name: %v, %v", dn, err)
	}
}

// Whatever a value holds, it stays one value of one name
func TestNamesReadBack(t *testing.T) {
	base, _ := ParseDN("ou=people,dc=home")
	for _, value := range []string{
		"alice", "alice@example.com", " space ", "#hash", "a,b", "a+b", `a\b`, `"q"`, "a=b", "<a>", ";", "陳大文", "a\x00b", "\x7f", "Ünal",
		"x,ou=people,dc=home", "bob,ou=services",
	} {
		dn := base.Child("uid", value)
		back, err := ParseDN(dn.String())
		if err != nil {
			t.Errorf("%q: %q does not read back: %v", value, dn.String(), err)
			continue
		}
		kind, got, ok := back.ChildOf(base)
		if !ok || kind != "uid" || got != value {
			t.Errorf("%q reads back as %q %q (%v)", value, kind, got, ok)
		}
		if back.Key() != dn.Key() {
			t.Errorf("%q: the key changed to %q", value, back.Key())
		}
		if !isBelow(dn.Key(), base.Key()) || isBelow(base.Key(), dn.Key()) {
			t.Errorf("%q is not below its parent", value)
		}
	}
	//A comma in a value must not make an entry of one branch part of another
	other, _ := ParseDN("ou=services,dc=home")
	if isBelow(other.Child("cn", "x,ou=people,dc=home").Key(), base.Key()) {
		t.Error("a value moved an entry into another branch")
	}
}

func testEntry() *Entry {
	name, _ := ParseDN("uid=alice,ou=people,dc=home")
	e := &Entry{Name: name, Attributes: []Attribute{
		{Name: "objectClass", Values: []string{"top", "person", "inetOrgPerson"}},
		{Name: "uid", Values: []string{"alice"}},
		{Name: "cn", Values: []string{"Alice Smith"}},
		{Name: "uidNumber", Values: []string{"70001"}},
		{Name: "homeDirectory", Values: []string{"/home/alice"}}, //arozos-lint-ignore: only a value
		{Name: "memberOf", Values: []string{"cn=Family,ou=groups,dc=home"}},
	}}
	e.build()
	return e
}

// Filters are written here the way the network carries them
func fAnd(parts ...[]byte) []byte { return tlv(classContext|constructed|0, parts...) }
func fOr(parts ...[]byte) []byte  { return tlv(classContext|constructed|1, parts...) }
func fNot(part []byte) []byte     { return tlv(classContext|constructed|2, part) }
func fPresent(name string) []byte { return text(classContext|7, name) }
func fMatch(op byte, name, value string) []byte {
	tag := map[byte]byte{'=': 3, '>': 5, '<': 6, '~': 8}[op]
	return tlv(classContext|constructed|tag, text(idOctets, name), text(idOctets, value))
}
func fEq(name, value string) []byte { return fMatch('=', name, value) }
func fSub(name string, parts ...[]byte) []byte {
	return tlv(classContext|constructed|4, text(idOctets, name), tlv(idSequence, parts...))
}
func fExt(rule, name, value string) []byte {
	return tlv(classContext|constructed|9, text(classContext|1, rule), text(classContext|2, name), text(classContext|3, value))
}

func TestFilters(t *testing.T) {
	first, mid, last := func(s string) []byte { return text(classContext|0, s) }, func(s string) []byte { return text(classContext|1, s) }, func(s string) []byte { return text(classContext|2, s) }
	tests := []struct {
		name string
		in   []byte
		want outcome
	}{
		{"present", fPresent("objectClass"), isTrue},
		{"present, other spelling", fPresent("USERID"), isTrue},
		{"not present", fPresent("mail"), isFalse},
		{"unknown attribute", fPresent("shoeSize"), isUndefined},
		{"equal", fEq("uid", "ALICE"), isTrue},
		{"equal with spaces", fEq("cn", " alice   smith "), isTrue},
		{"different", fEq("uid", "bob"), isFalse},
		{"group by name", fEq("memberOf", "CN=family, OU=Groups, DC=home"), isTrue},
		{"group by something that is no name", fEq("memberOf", "family"), isUndefined},
		{"exact attribute, other case", fEq("homeDirectory", "/home/Alice"), isFalse}, //arozos-lint-ignore: only a value
		{"number", fEq("uidNumber", "070001"), isTrue},
		{"number that is none", fEq("uidNumber", "x"), isUndefined},
		{"at least", fMatch('>', "uidNumber", "9"), isTrue},
		{"at most", fMatch('<', "uidNumber", "9"), isFalse},
		{"approximately", fMatch('~', "cn", "alice smith"), isTrue},
		{"starts with", fSub("cn", first("ali")), isTrue},
		{"contains", fSub("cn", mid("CE s")), isTrue},
		{"ends with", fSub("cn", last("smith")), isTrue},
		{"all three", fSub("cn", first("a"), mid("ce"), last("h")), isTrue},
		{"parts may not overlap", fSub("uid", first("alic"), last("lice")), isFalse},
		{"wrong order", fSub("cn", mid("smith"), mid("alice")), isFalse},
		{"part of a group name", fSub("memberOf", first("cn=fam")), isUndefined},
		{"and", fAnd(fEq("uid", "alice"), fPresent("cn")), isTrue},
		{"and nothing", fAnd(), isTrue},
		{"or nothing", fOr(), isFalse},
		{"or", fOr(fEq("uid", "bob"), fEq("uid", "alice")), isTrue},
		{"not", fNot(fEq("uid", "bob")), isTrue},
		{"not a missing attribute", fNot(fPresent("mail")), isTrue},
		{"not an unknown attribute lets nobody in", fNot(fEq("shoeSize", "40")), isUndefined},
		{"or with unknown", fOr(fEq("shoeSize", "40"), fEq("uid", "alice")), isTrue},
		{"and with unknown", fAnd(fEq("shoeSize", "40"), fEq("uid", "alice")), isUndefined},
		{"closed accounts of Active Directory", fNot(fExt(ruleBitAnd, "userAccountControl", "2")), isTrue},
		{"bits", fExt(ruleBitAnd, "uidNumber", "1"), isTrue},
		{"group in chain", fExt(ruleInChain, "memberOf", "cn=family,ou=groups,dc=home"), isTrue},
		{"unknown rule", fExt("1.2.3", "uid", "alice"), isUndefined},
	}
	e := testEntry()
	for _, c := range tests {
		element, _, err := readElement(c.in)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		f, err := parseFilter(element)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if got := f.eval(e); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestFilterLimits(t *testing.T) {
	deep := fPresent("uid")
	for i := 0; i < 5000; i++ {
		deep = fNot(deep)
	}
	e, _, _ := readElement(deep)
	if _, err := parseFilter(e); err != errFilterTooComplex {
		t.Errorf("5000 levels: %v", err)
	}
	wide := [][]byte{}
	for i := 0; i < 5000; i++ {
		wide = append(wide, fPresent("uid"))
	}
	e, _, _ = readElement(fOr(wide...))
	if _, err := parseFilter(e); err != errFilterTooComplex {
		t.Errorf("5000 items: %v", err)
	}
	parts := [][]byte{}
	for i := 0; i < 5000; i++ {
		parts = append(parts, text(classContext|1, "a"))
	}
	e, _, _ = readElement(fSub("cn", parts...))
	if _, err := parseFilter(e); err != errFilterTooComplex {
		t.Errorf("5000 parts: %v", err)
	}
	for name, in := range map[string][]byte{
		"empty substrings": fSub("cn"),
		"start twice":      fSub("cn", text(classContext|0, "a"), text(classContext|0, "b")),
		"end not last":     fSub("cn", text(classContext|2, "a"), text(classContext|1, "b")),
		"unknown kind":     tlv(classContext|constructed|12, nil),
		"two in a not":     tlv(classContext|constructed|2, fPresent("uid"), fPresent("cn")),
	} {
		e, _, _ := readElement(in)
		if _, err := parseFilter(e); err != errMalformed {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func searchMessage(id int64, base string, scope int64, filter []byte, attributes ...string) []byte {
	list := [][]byte{}
	for _, a := range attributes {
		list = append(list, text(idOctets, a))
	}
	return tlv(idSequence, number(idInteger, id), tlv(opSearchRequest,
		text(idOctets, base), number(idEnumerated, scope), number(idEnumerated, 0),
		number(idInteger, 0), number(idInteger, 0), tlv(idBoolean, []byte{0}),
		filter, tlv(idSequence, list...)))
}

func bindMessage(id int64, name, password string) []byte {
	return tlv(idSequence, number(idInteger, id), tlv(opBindRequest,
		number(idInteger, 3), text(idOctets, name), text(classContext|0, password)))
}

// Damaged messages may be refused, but must never end in a crash or in a
// value longer than the message
func TestDamagedMessages(t *testing.T) {
	seeds := [][]byte{
		bindMessage(1, "uid=alice,ou=people,dc=home", "secret"),
		searchMessage(2, "dc=home", 2, fAnd(fEq("uid", "alice"), fNot(fSub("cn", text(classContext|0, "b"))), fExt(ruleBitAnd, "userAccountControl", "2")), "uid", "cn"),
		tlv(idSequence, number(idInteger, 3), tlv(opExtendedRequest, text(classContext|0, oidPasswordModify),
			tlv(classContext|1, tlv(idSequence, text(classContext|0, "uid=alice"), text(classContext|1, "a"), text(classContext|2, "b"))))),
		tlv(idSequence, number(idInteger, 4), text(opDelRequest, "cn=x"), tlv(classContext|constructed|0,
			tlv(idSequence, text(idOctets, oidPagedResults), tlv(idBoolean, []byte{255}), tlv(idOctets, tlv(idSequence, number(idInteger, 5), text(idOctets, "")))))),
	}
	edges := []byte{0, 1, 2, 0x7f, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0xfe, 0xff, idSequence}
	entry := testEntry()
	try := func(message []byte) {
		body, err := readMessage(bufio.NewReader(bytes.NewReader(message)), smallMessage)
		if err != nil {
			return
		}
		r, err := parseRequest(body)
		if err != nil {
			return
		}
		if q, err := parseSearch(r); err == nil {
			q.filter.eval(entry)
			ParseDN(q.base)
		}
	}
	for _, seed := range seeds {
		for at := range seed {
			for _, value := range edges {
				changed := append([]byte{}, seed...)
				changed[at] = value
				try(changed)
			}
			try(seed[:at])
		}
	}
	random := rand.New(rand.NewSource(1))
	for i := 0; i < 200000; i++ {
		changed := append([]byte{}, seeds[random.Intn(len(seeds))]...)
		for n := 1 + random.Intn(4); n > 0; n-- {
			changed[random.Intn(len(changed))] = byte(random.Intn(256))
		}
		try(changed)
	}
	for i := 0; i < 200000; i++ {
		junk := make([]byte, random.Intn(40))
		random.Read(junk)
		readElement(junk)
		ParseDN(string(junk))
		ParseDN("uid=" + string(junk))
	}
}
