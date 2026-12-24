package ldapserver

import (
	"errors"
	"strconv"
	"strings"
)

/*
	filter.go

	Search filters (RFC 4511, 4.5.1.7) with their three outcomes. Only an
	entry whose filter is true is found; "undefined" stays undefined inside a
	"not".
*/

const (
	maxFilterDepth = 20
	maxFilterItems = 256
)

var errFilterTooComplex = errors.New("the search filter is too complex")

type outcome int

const (
	isFalse outcome = iota
	isTrue
	isUndefined
)

func fromBool(b bool) outcome {
	if b {
		return isTrue
	}
	return isFalse
}

type filter interface {
	eval(e *Entry) outcome
}

type (
	andFilter []filter
	orFilter  []filter
	notFilter struct{ inner filter }

	presentFilter struct{ attribute string }

	//undefinedFilter names something this server does not know
	undefinedFilter struct{}

	//matchFilter compares with one prepared value
	matchFilter struct {
		attribute string
		kind      syntax
		op        byte //'=', '>' (at least) or '<' (at most)
		value     string
	}

	substringFilter struct {
		attribute string
		kind      syntax
		initial   string
		any       []string
		final     string
	}

	//bitFilter is Active Directory's test for set bits
	bitFilter struct {
		attribute string
		mask      int64
		all       bool
	}
)

func (f andFilter) eval(e *Entry) outcome {
	result := isTrue
	for _, inner := range f {
		switch inner.eval(e) {
		case isFalse:
			return isFalse
		case isUndefined:
			result = isUndefined
		}
	}
	return result
}

func (f orFilter) eval(e *Entry) outcome {
	result := isFalse
	for _, inner := range f {
		switch inner.eval(e) {
		case isTrue:
			return isTrue
		case isUndefined:
			result = isUndefined
		}
	}
	return result
}

func (f notFilter) eval(e *Entry) outcome {
	switch f.inner.eval(e) {
	case isTrue:
		return isFalse
	case isFalse:
		return isTrue
	}
	return isUndefined
}

func (undefinedFilter) eval(*Entry) outcome { return isUndefined }

func (f presentFilter) eval(e *Entry) outcome {
	return fromBool(e.index[f.attribute] != nil)
}

func (f matchFilter) eval(e *Entry) outcome {
	attribute := e.index[f.attribute]
	if attribute == nil {
		return isFalse
	}
	for _, value := range attribute.values {
		if f.op == '=' {
			if value == f.value {
				return isTrue
			}
			continue
		}
		order := strings.Compare(value, f.value)
		if f.kind == syntaxInteger {
			a, _ := strconv.ParseInt(value, 10, 64)
			b, _ := strconv.ParseInt(f.value, 10, 64)
			order = 0
			if a < b {
				order = -1
			} else if a > b {
				order = 1
			}
		}
		if f.op == '>' && order >= 0 || f.op == '<' && order <= 0 {
			return isTrue
		}
	}
	return isFalse
}

func (f substringFilter) eval(e *Entry) outcome {
	attribute := e.index[f.attribute]
	if attribute == nil {
		return isFalse
	}
	for _, value := range attribute.values {
		if f.matches(value) {
			return isTrue
		}
	}
	return isFalse
}

func (f substringFilter) matches(value string) bool {
	if !strings.HasPrefix(value, f.initial) {
		return false
	}
	value = value[len(f.initial):]
	for _, part := range f.any {
		at := strings.Index(value, part)
		if at < 0 {
			return false
		}
		value = value[at+len(part):]
	}
	return strings.HasSuffix(value, f.final)
}

func (f bitFilter) eval(e *Entry) outcome {
	attribute := e.index[f.attribute]
	if attribute == nil {
		return isFalse
	}
	for _, value := range attribute.values {
		n, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			continue
		}
		if f.all && n&f.mask == f.mask || !f.all && n&f.mask != 0 {
			return isTrue
		}
	}
	return isFalse
}

type filterParser struct{ items int }

// parseFilter reads the filter of a search request
func parseFilter(e element) (filter, error) {
	p := &filterParser{}
	return p.parse(e, 0)
}

func (p *filterParser) parse(e element, depth int) (filter, error) {
	p.items++
	if depth > maxFilterDepth || p.items > maxFilterItems {
		return nil, errFilterTooComplex
	}
	switch e.id {
	case classContext | constructed | 0, classContext | constructed | 1:
		list := []filter{}
		for body := e.body; len(body) > 0; {
			child, rest, err := readElement(body)
			if err != nil {
				return nil, err
			}
			inner, err := p.parse(child, depth+1)
			if err != nil {
				return nil, err
			}
			list = append(list, inner)
			body = rest
		}
		if e.id&0x1f == 0 {
			return andFilter(list), nil
		}
		return orFilter(list), nil
	case classContext | constructed | 2:
		child, rest, err := readElement(e.body)
		if err != nil {
			return nil, err
		}
		if len(rest) != 0 {
			return nil, errMalformed
		}
		inner, err := p.parse(child, depth+1)
		if err != nil {
			return nil, err
		}
		return notFilter{inner}, nil
	case classContext | constructed | 3, classContext | constructed | 8:
		return parseMatch(e.body, '=')
	case classContext | constructed | 5:
		return parseMatch(e.body, '>')
	case classContext | constructed | 6:
		return parseMatch(e.body, '<')
	case classContext | constructed | 4:
		return p.parseSubstrings(e.body)
	case classContext | 7:
		known := lookupAttribute(string(e.body))
		if known == nil {
			return undefinedFilter{}, nil
		}
		return presentFilter{canonical(known.names[0])}, nil
	case classContext | constructed | 9:
		return parseExtensible(e.body)
	}
	return nil, errMalformed
}

func parseMatch(body []byte, op byte) (filter, error) {
	attribute, rest, err := take(body, idOctets)
	if err != nil {
		return nil, err
	}
	value, rest, err := take(rest, idOctets)
	if err != nil {
		return nil, err
	}
	if len(rest) != 0 {
		return nil, errMalformed
	}
	return newMatch(string(attribute.body), op, string(value.body)), nil
}

func newMatch(attribute string, op byte, value string) filter {
	known := lookupAttribute(attribute)
	if known == nil {
		return undefinedFilter{}
	}
	prepared, ok := prepare(known.syntax, value)
	if !ok || known.syntax == syntaxName && op != '=' {
		return undefinedFilter{}
	}
	return matchFilter{attribute: canonical(known.names[0]), kind: known.syntax, op: op, value: prepared}
}

func (p *filterParser) parseSubstrings(body []byte) (filter, error) {
	attribute, rest, err := take(body, idOctets)
	if err != nil {
		return nil, err
	}
	parts, rest, err := take(rest, idSequence)
	if err != nil {
		return nil, err
	}
	if len(rest) != 0 || len(parts.body) == 0 {
		return nil, errMalformed
	}
	f := substringFilter{}
	known := lookupAttribute(string(attribute.body))
	for body := parts.body; len(body) > 0; {
		part, rest, err := readElement(body)
		if err != nil {
			return nil, err
		}
		p.items++
		if p.items > maxFilterItems {
			return nil, errFilterTooComplex
		}
		value := string(part.body)
		if known != nil && known.syntax == syntaxText {
			value = strings.ToLower(value)
		}
		switch {
		case part.id == classContext|0 && len(body) == len(parts.body):
			f.initial = value
		case part.id == classContext|1:
			f.any = append(f.any, value)
		case part.id == classContext|2 && len(rest) == 0:
			f.final = value
		default:
			return nil, errMalformed
		}
		body = rest
	}
	if known == nil || known.syntax == syntaxName || known.syntax == syntaxInteger {
		return undefinedFilter{}, nil
	}
	f.attribute = canonical(known.names[0])
	f.kind = known.syntax
	return f, nil
}

// Matching rules of extensible filters. The first group behaves like a normal
// comparison here: groups of ArozOS do not contain groups, so Active
// Directory's "in chain" rule finds the same as a plain one.
const (
	ruleInChain = "1.2.840.113556.1.4.1941"
	ruleBitAnd  = "1.2.840.113556.1.4.803"
	ruleBitOr   = "1.2.840.113556.1.4.804"
)

func parseExtensible(body []byte) (filter, error) {
	rule, attribute, value := "", "", ""
	hasValue := false
	for len(body) > 0 {
		part, rest, err := readElement(body)
		if err != nil {
			return nil, err
		}
		switch part.id {
		case classContext | 1:
			rule = string(part.body)
		case classContext | 2:
			attribute = string(part.body)
		case classContext | 3:
			value, hasValue = string(part.body), true
		case classContext | 4:
			//The parts of the name are attributes of the entry as well
		default:
			return nil, errMalformed
		}
		body = rest
	}
	if !hasValue {
		return nil, errMalformed
	}
	known := lookupAttribute(attribute)
	if known == nil {
		return undefinedFilter{}, nil
	}
	switch strings.ToLower(rule) {
	case "", ruleInChain, "caseignorematch", "2.5.13.2", "distinguishednamematch", "2.5.13.1", "integermatch", "2.5.13.14":
		return newMatch(attribute, '=', value), nil
	case ruleBitAnd, ruleBitOr:
		mask, err := strconv.ParseInt(value, 10, 64)
		if err != nil || known.syntax != syntaxInteger {
			return undefinedFilter{}, nil
		}
		return bitFilter{attribute: canonical(known.names[0]), mask: mask, all: rule == ruleBitAnd}, nil
	}
	return undefinedFilter{}, nil
}
