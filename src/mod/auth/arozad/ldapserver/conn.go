package ldapserver

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Operations (RFC 4511, the APPLICATION tags)
const (
	opBindRequest     = classApplication | constructed | 0
	opBindResponse    = classApplication | constructed | 1
	opUnbindRequest   = classApplication | 2
	opSearchRequest   = classApplication | constructed | 3
	opSearchEntry     = classApplication | constructed | 4
	opSearchDone      = classApplication | constructed | 5
	opModifyRequest   = classApplication | constructed | 6
	opModifyResponse  = classApplication | constructed | 7
	opAddRequest      = classApplication | constructed | 8
	opAddResponse     = classApplication | constructed | 9
	opDelRequest      = classApplication | 10
	opDelResponse     = classApplication | constructed | 11
	opModDNRequest    = classApplication | constructed | 12
	opModDNResponse   = classApplication | constructed | 13
	opCompareRequest  = classApplication | constructed | 14
	opCompareResponse = classApplication | constructed | 15
	opAbandonRequest  = classApplication | 16
	opExtendedRequest = classApplication | constructed | 23
	opExtendedAnswer  = classApplication | constructed | 24
)

const (
	oidStartTLS       = "1.3.6.1.4.1.1466.20037"
	oidDisconnection  = "1.3.6.1.4.1.1466.20036"
	oidPasswordModify = "1.3.6.1.4.1.4203.1.11.1"
	oidWhoAmI         = "1.3.6.1.4.1.4203.1.11.3"
	oidPagedResults   = "1.2.840.113556.1.4.319"
	oidManageDsaIT    = "2.16.840.1.113730.3.4.2"
)

const maxPasswordLength = 1024

type conn struct {
	server *Server
	raw    net.Conn //The TCP connection, which close ends
	ip     string

	net    net.Conn //raw, or TLS on top of it
	reader *bufio.Reader
	writer *bufio.Writer
	secure bool

	mu  sync.Mutex
	who Identity
}

func newConn(s *Server, raw net.Conn, ip string) *conn {
	c := &conn{server: s, raw: raw, ip: ip}
	c.use(raw)
	return c
}

func (c *conn) use(n net.Conn) {
	c.net = n
	c.reader = bufio.NewReaderSize(n, 4<<10)
	c.writer = bufio.NewWriterSize(n, 16<<10)
}

func (c *conn) close() { c.raw.Close() }

func (c *conn) identity() Identity {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.who
}

func (c *conn) setIdentity(who Identity) {
	c.mu.Lock()
	c.who = who
	c.mu.Unlock()
}

func (c *conn) client() Client {
	return Client{IP: c.ip, Secure: c.secure || isLocal(c.ip)}
}

// passwordsAllowed reports whether a password may be sent on this connection
func (c *conn) passwordsAllowed() bool {
	return c.server.config.AllowPlain || c.client().Secure
}

func (c *conn) startTLS() error {
	secured := tls.Server(c.raw, c.server.config.TLS)
	ctx, cancel := context.WithTimeout(context.Background(), handshakeTimeout)
	defer cancel()
	if err := secured.HandshakeContext(ctx); err != nil {
		return err
	}
	c.use(secured)
	c.secure = true
	return nil
}

// request is one LDAPMessage
type request struct {
	id       int64
	op       element
	controls []control
}

type control struct {
	oid      string
	critical bool
	value    []byte
}

func (c *conn) serve(implicitTLS bool) {
	defer c.server.forget(c)
	defer c.close()
	defer func() { c.net.Close() }() //Ends the TLS session properly
	defer func() {
		//A mistake in here must cost one client its connection, not the server
		if r := recover(); r != nil {
			c.server.log("a request failed", fmt.Errorf("%v", r))
		}
	}()

	if implicitTLS {
		if err := c.startTLS(); err != nil {
			return
		}
	}
	for {
		limit, wait := smallMessage, anonymousTimeout
		if c.identity() != nil {
			limit, wait = largeMessage, idleTimeout
		}
		c.net.SetReadDeadline(time.Now().Add(wait))
		message, err := readMessage(c.reader, limit)
		if err == nil {
			var r request
			if r, err = parseRequest(message); err == nil {
				if more := c.handle(r); !more {
					return
				}
				continue
			}
		}
		if errors.Is(err, errMalformed) || errors.Is(err, errTooLarge) {
			c.disconnect(CodeProtocolError, err.Error())
		}
		return
	}
}

func parseRequest(message []byte) (request, error) {
	r := request{}
	id, rest, err := takeInteger(message, idInteger)
	if err != nil {
		return r, err
	}
	if id <= 0 || id > 1<<31-1 {
		return r, errMalformed
	}
	r.id = id
	if r.op, rest, err = readElement(rest); err != nil {
		return r, err
	}
	if len(rest) == 0 {
		return r, nil
	}
	list, _, err := take(rest, classContext|constructed|0)
	if err != nil {
		return r, err
	}
	for body := list.body; len(body) > 0; {
		var e element
		if e, body, err = take(body, idSequence); err != nil {
			return r, err
		}
		one := control{}
		oid, rest, err := take(e.body, idOctets)
		if err != nil {
			return r, err
		}
		one.oid = string(oid.body)
		for len(rest) > 0 {
			var part element
			if part, rest, err = readElement(rest); err != nil {
				return r, err
			}
			switch part.id {
			case idBoolean:
				if one.critical, err = part.boolean(); err != nil {
					return r, err
				}
			case idOctets:
				one.value = part.body
			default:
				return r, errMalformed
			}
		}
		r.controls = append(r.controls, one)
		if len(r.controls) > 32 {
			return r, errMalformed
		}
	}
	return r, nil
}

// send writes one message. parts follow the message id.
func (c *conn) send(id int64, parts ...[]byte) error {
	c.net.SetWriteDeadline(time.Now().Add(writeTimeout))
	_, err := c.writer.Write(tlv(idSequence, append([][]byte{number(idInteger, id)}, parts...)...))
	return err
}

func resultParts(code int, matched, message string) []byte {
	return append(append(number(idEnumerated, int64(code)), text(idOctets, matched)...), text(idOctets, message)...)
}

// answer sends a result and flushes. It reports whether to go on.
func (c *conn) answer(r request, op byte, err error, extra ...[]byte) bool {
	code, message := c.codeOf(err)
	parts := append([][]byte{resultParts(code, "", message)}, extra...)
	if c.send(r.id, tlv(op, parts...)) != nil {
		return false
	}
	return c.writer.Flush() == nil
}

// codeOf turns an error into what the client is told
func (c *conn) codeOf(err error) (int, string) {
	if err == nil {
		return CodeSuccess, ""
	}
	var known *Error
	if errors.As(err, &known) {
		return known.Code, known.Message
	}
	c.server.log("a request of "+c.ip+" failed", err)
	return CodeOther, "internal error"
}

// disconnect tells the client why the connection ends (RFC 4511, 4.4.1)
func (c *conn) disconnect(code int, message string) {
	c.send(0, tlv(opExtendedAnswer, resultParts(code, "", message), text(classContext|10, oidDisconnection)))
	c.writer.Flush()
}

var responseOf = map[byte]byte{
	opBindRequest:     opBindResponse,
	opSearchRequest:   opSearchDone,
	opModifyRequest:   opModifyResponse,
	opAddRequest:      opAddResponse,
	opDelRequest:      opDelResponse,
	opModDNRequest:    opModDNResponse,
	opCompareRequest:  opCompareResponse,
	opExtendedRequest: opExtendedAnswer,
}

// handle carries out one request and reports whether the connection goes on
func (c *conn) handle(r request) bool {
	switch r.op.id {
	case opUnbindRequest:
		return false
	case opAbandonRequest:
		//Requests are answered one after another, so it is done already
		return true
	}
	response, known := responseOf[r.op.id]
	if !known {
		c.disconnect(CodeProtocolError, "unknown operation")
		return false
	}
	for _, one := range r.controls {
		if one.critical && one.oid != oidManageDsaIT && !(one.oid == oidPagedResults && r.op.id == opSearchRequest) {
			return c.answer(r, response, Errorf(CodeUnavailableCriticalExtension, "control %s is not supported", printable(one.oid)))
		}
	}

	var err error
	switch r.op.id {
	case opBindRequest:
		err = c.bind(r)
	case opSearchRequest:
		return c.search(r)
	case opCompareRequest:
		err = c.compare(r)
	case opDelRequest:
		err = c.delete(r)
	case opExtendedRequest:
		return c.extended(r)
	default:
		err = Errorf(CodeUnwillingToPerform, "this directory is read only")
		if c.identity() == nil {
			err = errSignInFirst
		}
	}
	if errors.Is(err, errMalformed) {
		c.disconnect(CodeProtocolError, err.Error())
		return false
	}
	return c.answer(r, response, err)
}

var (
	errSignInFirst = Errorf(CodeInsufficientAccess, "sign in first")
	errEncrypt     = Errorf(CodeConfidentialityRequired, "use LDAPS or StartTLS, passwords are not accepted unencrypted")
	errNoEntry     = Errorf(CodeNoSuchObject, "")
	errBadName     = Errorf(CodeInvalidDNSyntax, "not a valid distinguished name")
)

func (c *conn) bind(r request) error {
	//Whatever happens next, the earlier sign-in is over
	client := c.client()
	client.Session = c.identity()
	c.setIdentity(nil)

	version, rest, err := takeInteger(r.op.body, idInteger)
	if err != nil {
		return err
	}
	name, rest, err := take(rest, idOctets)
	if err != nil {
		return err
	}
	credentials, rest, err := readElement(rest)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return errMalformed
	}
	if version != 3 {
		return Errorf(CodeProtocolError, "only LDAP version 3 is supported")
	}
	if credentials.id != classContext|0 {
		return Errorf(CodeAuthMethodNotSupported, "only sign-in with a name and password is supported")
	}
	password := string(credentials.body)
	if password == "" {
		if len(name.body) == 0 {
			//Anonymous, which may only read what the server can do
			return nil
		}
		//Apps that forget to check for an empty password would take a
		//success here for a correct one (RFC 4513, 5.1.2)
		return Errorf(CodeUnwillingToPerform, "a password is required")
	}
	if !c.passwordsAllowed() {
		return errEncrypt
	}
	if len(password) > maxPasswordLength || !utf8.ValidString(password) {
		return Errorf(CodeInvalidCredentials, "wrong name or password")
	}
	dn, err := ParseDN(string(name.body))
	if err != nil || len(dn) == 0 {
		return errBadName
	}
	who, err := c.server.config.Backend.Bind(client, dn, password)
	if err != nil {
		return err
	}
	c.setIdentity(who)
	return nil
}

// tree is what the signed in client may read
func (c *conn) tree() (*Tree, error) {
	who := c.identity()
	tree, err := c.server.config.Backend.Tree(who)
	if err != nil {
		return nil, err
	}
	if tree == nil {
		return nil, errSignInFirst
	}
	return tree, nil
}

type searchRequest struct {
	base       string
	scope      int64
	sizeLimit  int64
	timeLimit  int64
	typesOnly  bool
	filter     filter
	attributes []string

	paged    bool
	pageSize int64
	cookie   string
}

func parseSearch(r request) (searchRequest, error) {
	q := searchRequest{}
	base, rest, err := take(r.op.body, idOctets)
	if err != nil {
		return q, err
	}
	q.base = string(base.body)
	if q.scope, rest, err = takeInteger(rest, idEnumerated); err != nil {
		return q, err
	}
	//derefAliases: there are none
	if _, rest, err = takeInteger(rest, idEnumerated); err != nil {
		return q, err
	}
	if q.sizeLimit, rest, err = takeInteger(rest, idInteger); err != nil {
		return q, err
	}
	if q.timeLimit, rest, err = takeInteger(rest, idInteger); err != nil {
		return q, err
	}
	typesOnly, rest, err := take(rest, idBoolean)
	if err != nil {
		return q, err
	}
	if q.typesOnly, err = typesOnly.boolean(); err != nil {
		return q, err
	}
	if q.scope < 0 || q.scope > 2 || q.sizeLimit < 0 || q.timeLimit < 0 {
		return q, errMalformed
	}
	condition, rest, err := readElement(rest)
	if err != nil {
		return q, err
	}
	if q.filter, err = parseFilter(condition); err != nil {
		return q, err
	}
	attributes, rest, err := take(rest, idSequence)
	if err != nil {
		return q, err
	}
	if len(rest) != 0 {
		return q, errMalformed
	}
	for body := attributes.body; len(body) > 0; {
		var e element
		if e, body, err = take(body, idOctets); err != nil {
			return q, err
		}
		q.attributes = append(q.attributes, string(e.body))
	}
	for _, one := range r.controls {
		if one.oid != oidPagedResults {
			continue
		}
		value, rest, err := take(one.value, idSequence)
		if err != nil || len(rest) != 0 {
			return q, errMalformed
		}
		size, rest, err := takeInteger(value.body, idInteger)
		if err != nil || size < 0 {
			return q, errMalformed
		}
		cookie, _, err := take(rest, idOctets)
		if err != nil {
			return q, err
		}
		q.paged, q.pageSize, q.cookie = true, size, string(cookie.body)
	}
	return q, nil
}

func (c *conn) search(r request) bool {
	q, err := parseSearch(r)
	if errors.Is(err, errMalformed) {
		c.disconnect(CodeProtocolError, err.Error())
		return false
	}
	if err != nil {
		return c.answer(r, opSearchDone, Errorf(CodeUnwillingToPerform, "%s", err.Error()))
	}
	base, err := ParseDN(q.base)
	if err != nil {
		return c.answer(r, opSearchDone, errBadName)
	}

	//What the server can do may be read by everybody, clients look at it
	//before they sign in
	if len(base) == 0 && q.scope == 0 {
		return c.sendOne(r, q, c.server.rootEntry())
	}
	if base.Key() == "cn=subschema" && q.scope == 0 {
		return c.sendOne(r, q, schemaEntry())
	}

	tree, err := c.tree()
	if err != nil {
		return c.answer(r, opSearchDone, err)
	}
	start := 0
	baseKey := base.Key()
	if len(base) > 0 && tree.byKey[baseKey] == nil {
		return c.answer(r, opSearchDone, errNoEntry)
	}
	if q.paged && q.cookie != "" {
		last, err := ParseDN(q.cookie)
		if err != nil || len(last) == 0 {
			return c.answer(r, opSearchDone, Errorf(CodeUnwillingToPerform, "unknown page"))
		}
		start = tree.after(len(last), last.Key())
	}

	limit := searchTimeout
	if q.timeLimit > 0 && q.timeLimit < int64(searchTimeout/time.Second) {
		limit = time.Duration(q.timeLimit) * time.Second
	}
	deadline := time.Now().Add(limit)
	selection := newSelection(q.attributes)
	sent := int64(0)
	cookie := ""
	last := ""
	for i := start; i < len(tree.entries); i++ {
		e := tree.entries[i]
		if i%64 == 0 && time.Now().After(deadline) {
			return c.answer(r, opSearchDone, Errorf(CodeTimeLimitExceeded, "the search took too long"))
		}
		if !inScope(e, baseKey, len(base), q.scope) || q.filter.eval(e) != isTrue {
			continue
		}
		if q.paged && sent >= q.pageSize {
			//There is at least one more
			cookie = last
			break
		}
		if q.sizeLimit > 0 && sent >= q.sizeLimit {
			err = Errorf(CodeSizeLimitExceeded, "")
			break
		}
		if c.sendEntry(r.id, e, selection, q.typesOnly) != nil {
			return false
		}
		sent++
		last = e.dn
	}
	if !q.paged {
		return c.answer(r, opSearchDone, err)
	}

	//The answer carries the place to go on from
	if q.pageSize == 0 {
		cookie = ""
	}
	code, message := c.codeOf(err)
	value := tlv(idSequence, number(idInteger, 0), text(idOctets, cookie))
	controls := tlv(classContext|constructed|0, tlv(idSequence, text(idOctets, oidPagedResults), tlv(idOctets, value)))
	if c.send(r.id, tlv(opSearchDone, resultParts(code, "", message)), controls) != nil {
		return false
	}
	return c.writer.Flush() == nil
}

func inScope(e *Entry, baseKey string, baseDepth int, scope int64) bool {
	switch scope {
	case 0:
		return e.key == baseKey
	case 1:
		return e.depth == baseDepth+1 && isBelow(e.key, baseKey)
	}
	return e.key == baseKey || isBelow(e.key, baseKey)
}

func (c *conn) sendOne(r request, q searchRequest, e *Entry) bool {
	e.build()
	wanted := newSelection(q.attributes)
	//Clients ask for these with "+", though here nothing is operational only
	wanted.user = wanted.user || wanted.operational
	if q.filter.eval(e) == isTrue && c.sendEntry(r.id, e, wanted, q.typesOnly) != nil {
		return false
	}
	return c.answer(r, opSearchDone, nil)
}

// selection is which attributes a client wants
type selection struct {
	user        bool
	operational bool
	names       map[string]bool
}

func newSelection(attributes []string) selection {
	s := selection{user: len(attributes) == 0, names: map[string]bool{}}
	for _, name := range attributes {
		switch name {
		case "*":
			s.user = true
		case "+":
			s.operational = true
		case "1.1":
			//No attributes, unless others are named as well
		default:
			s.names[canonical(name)] = true
		}
	}
	return s
}

func (s selection) wants(a Attribute) bool {
	if a.Operational && s.operational || !a.Operational && s.user {
		return true
	}
	return s.names[canonical(a.Name)]
}

func (c *conn) sendEntry(id int64, e *Entry, wanted selection, typesOnly bool) error {
	attributes := [][]byte{}
	for _, attribute := range e.Attributes {
		if !wanted.wants(attribute) {
			continue
		}
		values := [][]byte{}
		if !typesOnly {
			for _, value := range attribute.Values {
				values = append(values, text(idOctets, value))
			}
		}
		attributes = append(attributes, tlv(idSequence, text(idOctets, attribute.Name), tlv(idSet, values...)))
	}
	return c.send(id, tlv(opSearchEntry, text(idOctets, e.dn), tlv(idSequence, attributes...)))
}

func (c *conn) compare(r request) error {
	name, rest, err := take(r.op.body, idOctets)
	if err != nil {
		return err
	}
	assertion, rest, err := take(rest, idSequence)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return errMalformed
	}
	attribute, rest, err := take(assertion.body, idOctets)
	if err != nil {
		return err
	}
	value, rest, err := take(rest, idOctets)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return errMalformed
	}
	dn, err := ParseDN(string(name.body))
	if err != nil {
		return errBadName
	}
	tree, err := c.tree()
	if err != nil {
		return err
	}
	e := tree.byKey[dn.Key()]
	if e == nil {
		return errNoEntry
	}
	if e.index[canonical(string(attribute.body))] == nil {
		return Errorf(CodeNoSuchAttribute, "")
	}
	if newMatch(string(attribute.body), '=', string(value.body)).eval(e) == isTrue {
		return Errorf(CodeCompareTrue, "")
	}
	return Errorf(CodeCompareFalse, "")
}

func (c *conn) delete(r request) error {
	who := c.identity()
	if who == nil {
		return errSignInFirst
	}
	dn, err := ParseDN(string(r.op.body))
	if err != nil || len(dn) == 0 {
		return errBadName
	}
	return c.server.config.Backend.Delete(c.client(), who, dn)
}

func (c *conn) extended(r request) bool {
	name, rest, err := take(r.op.body, classContext|0)
	if err != nil {
		c.disconnect(CodeProtocolError, err.Error())
		return false
	}
	var value []byte
	if len(rest) > 0 {
		e, _, err := take(rest, classContext|1)
		if err != nil {
			c.disconnect(CodeProtocolError, err.Error())
			return false
		}
		value = e.body
	}
	oid := string(name.body)
	switch oid {
	case oidStartTLS:
		return c.upgrade(r)
	case oidWhoAmI:
		answer := ""
		if who := c.identity(); who != nil {
			answer = who.AuthzID()
		}
		return c.answer(r, opExtendedAnswer, nil, text(classContext|11, answer))
	case oidPasswordModify:
		err := c.changePassword(value)
		if errors.Is(err, errMalformed) {
			c.disconnect(CodeProtocolError, err.Error())
			return false
		}
		return c.answer(r, opExtendedAnswer, err)
	}
	return c.answer(r, opExtendedAnswer, Errorf(CodeProtocolError, "operation %s is not supported", printable(oid)))
}

func (c *conn) upgrade(r request) bool {
	name := text(classContext|10, oidStartTLS)
	if c.secure {
		return c.answer(r, opExtendedAnswer, Errorf(CodeOperationsError, "the connection is encrypted already"), name)
	}
	if c.server.config.TLS == nil {
		return c.answer(r, opExtendedAnswer, Errorf(CodeUnavailable, "this server has no certificate"), name)
	}
	if c.reader.Buffered() > 0 {
		//Something was sent along unencrypted that would be taken for a
		//request made after the encryption started
		return false
	}
	c.setIdentity(nil)
	if !c.answer(r, opExtendedAnswer, nil, name) {
		return false
	}
	return c.startTLS() == nil
}

func (c *conn) changePassword(value []byte) error {
	target, oldPassword, newPassword := "", "", ""
	if len(value) > 0 {
		list, rest, err := take(value, idSequence)
		if err != nil {
			return err
		}
		if len(rest) != 0 {
			return errMalformed
		}
		for body := list.body; len(body) > 0; {
			var part element
			if part, body, err = readElement(body); err != nil {
				return err
			}
			switch part.id {
			case classContext | 0:
				target = string(part.body)
			case classContext | 1:
				oldPassword = string(part.body)
			case classContext | 2:
				newPassword = string(part.body)
			default:
				return errMalformed
			}
		}
	}
	who := c.identity()
	if who == nil {
		return errSignInFirst
	}
	if !c.passwordsAllowed() {
		return errEncrypt
	}
	if newPassword == "" {
		return Errorf(CodeUnwillingToPerform, "a new password is required")
	}
	if oldPassword == "" {
		return Errorf(CodeUnwillingToPerform, "the old password is required")
	}
	if len(newPassword) > maxPasswordLength || !utf8.ValidString(newPassword) {
		return Errorf(CodeUnwillingToPerform, "the new password is too long or not valid text")
	}
	var dn DN
	if target != "" {
		if len(target) > 3 && strings.EqualFold(target[:3], "dn:") {
			target = target[3:]
		}
		parsed, err := ParseDN(target)
		if err != nil || len(parsed) == 0 {
			return errBadName
		}
		dn = parsed
	}
	return c.server.config.Backend.ChangePassword(c.client(), who, dn, oldPassword, newPassword)
}

// printable keeps what a client sent out of answers when it is not an OID
func printable(oid string) string {
	if len(oid) > 128 {
		return "(unknown)"
	}
	for i := 0; i < len(oid); i++ {
		if oid[i] != '.' && (oid[i] < '0' || oid[i] > '9') {
			return "(unknown)"
		}
	}
	return oid
}

// rootEntry tells clients what the server can do (RFC 4512, 5.1)
func (s *Server) rootEntry() *Entry {
	extensions := []string{oidPasswordModify, oidWhoAmI}
	if s.config.TLS != nil {
		extensions = append(extensions, oidStartTLS)
	}
	return &Entry{Attributes: []Attribute{
		{Name: "objectClass", Values: []string{"top"}},
		{Name: "namingContexts", Values: []string{s.config.BaseDN}},
		{Name: "defaultNamingContext", Values: []string{s.config.BaseDN}},
		{Name: "supportedLDAPVersion", Values: []string{"3"}},
		{Name: "supportedControl", Values: []string{oidPagedResults, oidManageDsaIT}},
		{Name: "supportedExtension", Values: extensions},
		{Name: "subschemaSubentry", Values: []string{"cn=Subschema"}},
		{Name: "vendorName", Values: []string{"ArozOS"}},
	}}
}

// schemaEntry lists the attributes and object classes (RFC 4512, 4.2)
func schemaEntry() *Entry {
	attributes := []string{}
	for i := range attributeTypes {
		attributes = append(attributes, attributeTypes[i].describe())
	}
	name, _ := ParseDN("cn=Subschema")
	return &Entry{Name: name, Attributes: []Attribute{
		{Name: "objectClass", Values: []string{"top", "subschema"}},
		{Name: "cn", Values: []string{"Subschema"}},
		{Name: "attributeTypes", Values: attributes, Operational: true},
		{Name: "objectClasses", Values: objectClasses, Operational: true},
	}}
}
