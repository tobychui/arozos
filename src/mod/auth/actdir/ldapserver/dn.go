package ldapserver

import (
	"encoding/hex"
	"errors"
	"sort"
	"strings"
	"unicode/utf8"
)

/*
	dn.go

	Distinguished names (RFC 4514). Names are compared by their key: the type
	and value of every part in one spelling, without regard to case and to
	repeated spaces, as the directory's attributes are defined.
*/

const (
	maxNameLength = 8 << 10
	maxNameParts  = 64
)

var errName = errors.New("not a valid distinguished name")

// AVA is one attribute and value of a name, such as uid and alice
type AVA struct {
	Type  string
	Value string
}

// RDN is one part of a name. It has more than one AVA only in names like
// cn=a+ou=b.
type RDN []AVA

// DN is a name, the entry's own part first
type DN []RDN

// ParseDN reads a name as a client writes it
func ParseDN(s string) (DN, error) {
	if len(s) > maxNameLength || !utf8.ValidString(s) {
		return nil, errName
	}
	p := nameParser{s: s}
	p.spaces()
	dn := DN{}
	if p.done() {
		return dn, nil
	}
	for {
		rdn := RDN{}
		for {
			ava, err := p.ava()
			if err != nil {
				return nil, err
			}
			rdn = append(rdn, ava)
			if p.done() || p.s[p.at] != '+' {
				break
			}
			p.at++
		}
		dn = append(dn, rdn)
		if len(dn) > maxNameParts {
			return nil, errName
		}
		if p.done() {
			return dn, nil
		}
		//ava stops only at the end, at +, and at one of these two
		p.at++
	}
}

type nameParser struct {
	s  string
	at int
}

func (p *nameParser) done() bool { return p.at >= len(p.s) }

func (p *nameParser) spaces() {
	for !p.done() && p.s[p.at] == ' ' {
		p.at++
	}
}

func (p *nameParser) ava() (AVA, error) {
	p.spaces()
	start := p.at
	for !p.done() && isTypeChar(p.s[p.at]) {
		p.at++
	}
	kind := p.s[start:p.at]
	p.spaces()
	if kind == "" || p.done() || p.s[p.at] != '=' {
		return AVA{}, errName
	}
	p.at++
	p.spaces()

	var value string
	var err error
	switch {
	case !p.done() && p.s[p.at] == '#':
		value, err = p.hexValue()
	case !p.done() && p.s[p.at] == '"':
		value, err = p.quotedValue()
	default:
		value, err = p.plainValue()
	}
	if err != nil {
		return AVA{}, err
	}
	if !p.done() && !isNameEnd(p.s[p.at]) {
		return AVA{}, errName
	}
	if value == "" || !utf8.ValidString(value) {
		return AVA{}, errName
	}
	if len(kind) > 4 && strings.EqualFold(kind[:4], "oid.") {
		kind = kind[4:]
	}
	return AVA{Type: kind, Value: value}, nil
}

func isTypeChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '.'
}

func isNameEnd(c byte) bool { return c == ',' || c == ';' || c == '+' }

// hexValue reads #04024869, the BER form of a value
func (p *nameParser) hexValue() (string, error) {
	p.at++
	start := p.at
	for !p.done() && !isNameEnd(p.s[p.at]) && p.s[p.at] != ' ' {
		p.at++
	}
	raw, err := hex.DecodeString(p.s[start:p.at])
	if err != nil {
		return "", errName
	}
	p.spaces()
	e, rest, err := readElement(raw)
	if err != nil || len(rest) != 0 || e.id&constructed != 0 {
		return "", errName
	}
	return string(e.body), nil
}

func (p *nameParser) quotedValue() (string, error) {
	p.at++
	out := []byte{}
	for !p.done() {
		switch c := p.s[p.at]; c {
		case '"':
			p.at++
			p.spaces()
			return string(out), nil
		case '\\':
			octet, err := p.escaped()
			if err != nil {
				return "", err
			}
			out = append(out, octet)
		default:
			out = append(out, c)
			p.at++
		}
	}
	return "", errName
}

func (p *nameParser) plainValue() (string, error) {
	out := []byte{}
	keep := 0 //Length up to the last character that is not a bare space
	for !p.done() && !isNameEnd(p.s[p.at]) {
		c := p.s[p.at]
		switch c {
		case '\\':
			octet, err := p.escaped()
			if err != nil {
				return "", err
			}
			out = append(out, octet)
			keep = len(out)
			continue
		case '"', '<', '>', 0:
			return "", errName
		}
		out = append(out, c)
		p.at++
		if c != ' ' {
			keep = len(out)
		}
	}
	return string(out[:keep]), nil
}

// escaped reads \, and \2C
func (p *nameParser) escaped() (byte, error) {
	rest := p.s[p.at+1:]
	if rest == "" {
		return 0, errName
	}
	if len(rest) >= 2 {
		if octet, err := hex.DecodeString(rest[:2]); err == nil {
			p.at += 3
			return octet[0], nil
		}
	}
	if strings.IndexByte(` ",+;<>=#\`, rest[0]) < 0 {
		return 0, errName
	}
	p.at += 2
	return rest[0], nil
}

// EscapeValue writes a value so that it stays one value inside a name
func EscapeValue(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c < 0x20 || c == 0x7f:
			out.WriteString(`\` + hex.EncodeToString([]byte{c}))
			continue
		case strings.IndexByte(`",+;<>=\`, c) >= 0,
			i == 0 && (c == ' ' || c == '#'),
			i == len(value)-1 && c == ' ':
			out.WriteByte('\\')
		}
		out.WriteByte(c)
	}
	return out.String()
}

func (d DN) String() string {
	parts := make([]string, 0, len(d))
	for _, rdn := range d {
		avas := make([]string, 0, len(rdn))
		for _, ava := range rdn {
			avas = append(avas, ava.Type+"="+EscapeValue(ava.Value))
		}
		parts = append(parts, strings.Join(avas, "+"))
	}
	return strings.Join(parts, ",")
}

// Key is the spelling names are compared by. Every separator inside a value
// is escaped, so a value can never look like a part of the name.
func (d DN) Key() string {
	parts := make([]string, 0, len(d))
	for _, rdn := range d {
		avas := make([]string, 0, len(rdn))
		for _, ava := range rdn {
			avas = append(avas, canonical(ava.Type)+"="+EscapeValue(fold(ava.Value)))
		}
		sort.Strings(avas)
		parts = append(parts, strings.Join(avas, "+"))
	}
	return strings.Join(parts, ",")
}

// Child is the name of an entry below this one
func (d DN) Child(kind, value string) DN {
	return append(DN{RDN{{Type: kind, Value: value}}}, d...)
}

// ChildOf returns the type (in its one spelling) and value of a name that
// lies directly below parent
func (d DN) ChildOf(parent DN) (kind, value string, ok bool) {
	if len(d) != len(parent)+1 || len(d[0]) != 1 || d[1:].Key() != parent.Key() {
		return "", "", false
	}
	return canonical(d[0][0].Type), d[0][0].Value, true
}

// Fold is how names and most attributes are compared: without case, and with
// runs of spaces as one
func Fold(value string) string { return fold(value) }

func fold(value string) string {
	return strings.ToLower(strings.Join(strings.Fields(value), " "))
}

func isBelow(key, base string) bool {
	return base == "" || strings.HasSuffix(key, ","+base)
}
