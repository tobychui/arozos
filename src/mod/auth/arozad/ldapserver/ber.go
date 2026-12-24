package ldapserver

import (
	"bufio"
	"errors"
	"io"
)

/*
	ber.go

	The small part of BER that LDAP uses (RFC 4511, 5.1): definite lengths
	and tags below 31 only. Everything read here comes from the network, so
	no length is trusted before it was compared with what is really there,
	and nothing is allocated on the word of a client.
*/

// Identifier octets
const (
	idBoolean    = 0x01
	idInteger    = 0x02
	idOctets     = 0x04
	idEnumerated = 0x0a
	idSequence   = 0x30
	idSet        = 0x31

	classApplication = 0x40
	classContext     = 0x80
	constructed      = 0x20
)

var (
	errMalformed = errors.New("malformed message")
	errTooLarge  = errors.New("message is too large")
)

// element is one tag, length and value. body points into the message.
type element struct {
	id   byte
	body []byte
}

// readElement takes the first element off b
func readElement(b []byte) (element, []byte, error) {
	if len(b) < 2 || b[0]&0x1f == 0x1f {
		return element{}, nil, errMalformed
	}
	id := b[0]
	size := uint64(b[1])
	b = b[2:]
	if size == 0x80 {
		//Indefinite length, not allowed in LDAP
		return element{}, nil, errMalformed
	}
	if size > 0x80 {
		n := int(size & 0x7f)
		if n > 4 || n > len(b) {
			return element{}, nil, errMalformed
		}
		size = 0
		for _, octet := range b[:n] {
			size = size<<8 | uint64(octet)
		}
		b = b[n:]
	}
	if size > uint64(len(b)) {
		return element{}, nil, errMalformed
	}
	return element{id: id, body: b[:size]}, b[size:], nil
}

// take reads the next element, which has to carry the given identifier
func take(b []byte, id byte) (element, []byte, error) {
	e, rest, err := readElement(b)
	if err != nil {
		return element{}, nil, err
	}
	if e.id != id {
		return element{}, nil, errMalformed
	}
	return e, rest, nil
}

// integer reads a signed number of at most 8 octets
func (e element) integer() (int64, error) {
	if len(e.body) == 0 || len(e.body) > 8 {
		return 0, errMalformed
	}
	value := int64(int8(e.body[0]))
	for _, octet := range e.body[1:] {
		value = value<<8 | int64(octet)
	}
	return value, nil
}

func (e element) boolean() (bool, error) {
	if len(e.body) != 1 {
		return false, errMalformed
	}
	return e.body[0] != 0, nil
}

func takeInteger(b []byte, id byte) (int64, []byte, error) {
	e, rest, err := take(b, id)
	if err != nil {
		return 0, nil, err
	}
	value, err := e.integer()
	return value, rest, err
}

// readMessage reads one LDAPMessage from a connection and returns what is
// inside its SEQUENCE. limit is the largest message to accept.
func readMessage(r *bufio.Reader, limit int) ([]byte, error) {
	id, err := r.ReadByte()
	if err != nil {
		return nil, err
	}
	if id != idSequence {
		return nil, errMalformed
	}
	first, err := r.ReadByte()
	if err != nil {
		return nil, unexpected(err)
	}
	size := uint64(first)
	if first == 0x80 {
		return nil, errMalformed
	}
	if first > 0x80 {
		n := int(first & 0x7f)
		if n > 4 {
			return nil, errTooLarge
		}
		size = 0
		for i := 0; i < n; i++ {
			octet, err := r.ReadByte()
			if err != nil {
				return nil, unexpected(err)
			}
			size = size<<8 | uint64(octet)
		}
	}
	if size > uint64(limit) {
		return nil, errTooLarge
	}
	body := make([]byte, int(size))
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, unexpected(err)
	}
	return body, nil
}

// unexpected keeps an end of the connection in the middle of a message apart
// from one between two messages
func unexpected(err error) error {
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

// tlv writes an element around the given parts
func tlv(id byte, parts ...[]byte) []byte {
	size := 0
	for _, part := range parts {
		size += len(part)
	}
	out := make([]byte, 0, size+6)
	out = append(out, id)
	switch {
	case size < 0x80:
		out = append(out, byte(size))
	case size < 1<<8:
		out = append(out, 0x81, byte(size))
	case size < 1<<16:
		out = append(out, 0x82, byte(size>>8), byte(size))
	case size < 1<<24:
		out = append(out, 0x83, byte(size>>16), byte(size>>8), byte(size))
	default:
		out = append(out, 0x84, byte(size>>24), byte(size>>16), byte(size>>8), byte(size))
	}
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

func text(id byte, value string) []byte {
	return tlv(id, []byte(value))
}

func number(id byte, value int64) []byte {
	octets := make([]byte, 0, 8)
	for shift := 56; shift >= 0; shift -= 8 {
		octets = append(octets, byte(value>>uint(shift)))
	}
	//Leave out leading octets that only repeat the sign
	for len(octets) > 1 && (octets[0] == 0 && octets[1]&0x80 == 0 || octets[0] == 0xff && octets[1]&0x80 != 0) {
		octets = octets[1:]
	}
	return tlv(id, octets)
}
