package ldapserver

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-ldap/ldap/v3"
)

const testBase = "dc=home,dc=arozad"

type testIdentity string

func (i testIdentity) AuthzID() string { return "dn:" + string(i) }

// testBackend is a directory of people kept in memory
type testBackend struct {
	mu        sync.Mutex
	passwords map[string]string //By name key
	anonymous bool              //Lets everybody read, like many servers do
	panics    bool
	deleted   []string
	people    int
}

func newTestBackend(people int) *testBackend {
	b := &testBackend{passwords: map[string]string{}, people: people}
	for i := 0; i < people; i++ {
		b.passwords[fmt.Sprintf("uid=user%d,ou=people,%s", i, testBase)] = fmt.Sprintf("password%d", i)
	}
	return b
}

func (b *testBackend) Bind(client Client, name DN, password string) (Identity, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.panics {
		panic("a mistake in the backend")
	}
	if want, ok := b.passwords[name.Key()]; !ok || want != password {
		return nil, Errorf(CodeInvalidCredentials, "wrong name or password")
	}
	return testIdentity(name.String()), nil
}

func (b *testBackend) Tree(who Identity) (*Tree, error) {
	if who == nil && !b.anonymous {
		return nil, nil
	}
	base, _ := ParseDN(testBase)
	people := base.Child("ou", "people")
	entries := []*Entry{
		{Name: base, Attributes: []Attribute{{Name: "objectClass", Values: []string{"dcObject"}}}},
		{Name: people, Attributes: []Attribute{{Name: "objectClass", Values: []string{"organizationalUnit"}}}},
	}
	for i := 0; i < b.people; i++ {
		name := fmt.Sprintf("user%d", i)
		entries = append(entries, &Entry{Name: people.Child("uid", name), Attributes: []Attribute{
			{Name: "objectClass", Values: []string{"person"}},
			{Name: "uid", Values: []string{name}},
			{Name: "memberOf", Values: []string{"cn=family,ou=groups," + testBase}},
			{Name: "entryUUID", Values: []string{fmt.Sprint(i)}, Operational: true},
		}})
	}
	return NewTree(entries), nil
}

func (b *testBackend) ChangePassword(client Client, who Identity, target DN, oldPassword, newPassword string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	name := strings.TrimPrefix(who.AuthzID(), "dn:")
	if target != nil && target.Key() != name {
		return Errorf(CodeInsufficientAccess, "only your own password")
	}
	if b.passwords[name] != oldPassword {
		return Errorf(CodeInvalidCredentials, "wrong password")
	}
	b.passwords[name] = newPassword
	return nil
}

func (b *testBackend) Delete(client Client, who Identity, name DN) error {
	b.deleted = append(b.deleted, name.Key())
	return errors.New("the disk is full")
}

func testCertificate(t *testing.T) *tls.Config {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
}

type testServer struct {
	*Server
	plain, secure string
	backend       *testBackend
}

func startServer(t *testing.T, people int, change func(*Config)) *testServer {
	t.Helper()
	backend := newTestBackend(people)
	config := Config{Backend: backend, BaseDN: testBase, TLS: testCertificate(t)}
	if change != nil {
		change(&config)
	}
	s := &testServer{Server: New(config), backend: backend}
	for _, implicit := range []bool{false, true} {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		if implicit {
			s.secure = listener.Addr().String()
		} else {
			s.plain = listener.Addr().String()
		}
		go s.Serve(listener, implicit)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// beStranger makes connections of this computer count as ones from outside
func beStranger(t *testing.T) {
	old := isLocal
	isLocal = func(string) bool { return false }
	t.Cleanup(func() { isLocal = old })
}

func dial(t *testing.T, address string) *ldap.Conn {
	t.Helper()
	c, err := ldap.DialURL(address, ldap.DialWithTLSConfig(&tls.Config{InsecureSkipVerify: true}))
	if err != nil {
		t.Fatal(err)
	}
	c.SetTimeout(10 * time.Second)
	t.Cleanup(func() { c.Close() })
	return c
}

func person(i int) string { return fmt.Sprintf("uid=user%d,ou=people,%s", i, testBase) }

func wantCode(t *testing.T, what string, err error, code uint16) {
	t.Helper()
	if code == 0 && err != nil || code != 0 && !ldap.IsErrorWithCode(err, code) {
		t.Errorf("%s: %v, want result %d", what, err, code)
	}
}

func request1(base string, scope int, filter string, attributes ...string) *ldap.SearchRequest {
	return ldap.NewSearchRequest(base, scope, 0, 0, 0, false, filter, attributes, nil)
}

func TestSignIn(t *testing.T) {
	s := startServer(t, 3, nil)
	c := dial(t, "ldaps://"+s.secure)
	wantCode(t, "wrong password", c.Bind(person(1), "wrong"), ldap.LDAPResultInvalidCredentials)
	wantCode(t, "unknown user", c.Bind(person(9), "password1"), ldap.LDAPResultInvalidCredentials)
	wantCode(t, "not a name", c.Bind("user1", "password1"), ldap.LDAPResultInvalidDNSyntax)
	wantCode(t, "name without password", c.UnauthenticatedBind(person(1)), ldap.LDAPResultUnwillingToPerform)
	wantCode(t, "anonymous", c.UnauthenticatedBind(""), 0)
	_, err := c.Search(request1(testBase, 2, "(objectClass=*)"))
	wantCode(t, "reading without signing in", err, ldap.LDAPResultInsufficientAccessRights)
	wantCode(t, "right password", c.Bind(person(1), "password1"), 0)
	who, err := c.WhoAmI(nil)
	if err != nil || who.AuthzID != "dn:"+person(1) {
		t.Errorf("who am I: %+v, %v", who, err)
	}
	if _, err := c.Search(request1(testBase, 2, "(objectClass=*)")); err != nil {
		t.Errorf("reading: %v", err)
	}
	//A failed attempt ends the session before it
	wantCode(t, "wrong password again", c.Bind(person(1), "wrong"), ldap.LDAPResultInvalidCredentials)
	_, err = c.Search(request1(testBase, 2, "(objectClass=*)"))
	wantCode(t, "reading after a failed sign-in", err, ldap.LDAPResultInsufficientAccessRights)
}

func TestPasswordsNeedEncryption(t *testing.T) {
	beStranger(t)
	s := startServer(t, 3, nil)
	c := dial(t, "ldap://"+s.plain)
	wantCode(t, "unencrypted", c.Bind(person(1), "password1"), ldap.LDAPResultConfidentialityRequired)
	if err := c.StartTLS(&tls.Config{InsecureSkipVerify: true}); err != nil {
		t.Fatal(err)
	}
	wantCode(t, "after StartTLS", c.Bind(person(1), "password1"), 0)
	wantCode(t, "over LDAPS", dial(t, "ldaps://"+s.secure).Bind(person(1), "password1"), 0)

	open := startServer(t, 3, func(c *Config) { c.AllowPlain = true })
	wantCode(t, "allowed by the administrator", dial(t, "ldap://"+open.plain).Bind(person(1), "password1"), 0)
}

// Requests sent along with StartTLS before the encryption must not be
// answered as if they had been encrypted
func TestStartTLSInjection(t *testing.T) {
	s := startServer(t, 3, nil)
	raw, err := net.Dial("tcp", s.plain)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	start := tlv(idSequence, number(idInteger, 1), tlv(opExtendedRequest, text(classContext|0, oidStartTLS)))
	raw.Write(append(start, bindMessage(2, person(1), "password1")...))
	raw.SetReadDeadline(time.Now().Add(5 * time.Second))
	if answer, _ := io.ReadAll(raw); len(answer) != 0 {
		t.Errorf("the server went on with % x", answer)
	}
}

func TestSearch(t *testing.T) {
	s := startServer(t, 25, nil)
	c := dial(t, "ldaps://"+s.secure)
	wantCode(t, "bind", c.Bind(person(0), "password0"), 0)
	tests := []struct {
		name   string
		base   string
		scope  int
		filter string
		want   int
		code   uint16
	}{
		{"everything", testBase, 2, "(objectClass=*)", 27, 0},
		{"people", testBase, 2, "(objectClass=person)", 25, 0},
		{"one level", testBase, 1, "(objectClass=*)", 1, 0},
		{"one level of people", "ou=people," + testBase, 1, "(objectClass=*)", 25, 0},
		{"only the entry", person(3), 0, "(objectClass=*)", 1, 0},
		{"other spelling of the base", "UID=User3, OU=PEOPLE, dc=home,dc=arozad", 0, "(objectClass=*)", 1, 0},
		{"by name", testBase, 2, "(&(objectClass=person)(uid=USER7))", 1, 0},
		{"by group", testBase, 2, "(memberOf=cn=family,ou=groups," + testBase + ")", 25, 0},
		{"start of the name", testBase, 2, "(uid=user1*)", 11, 0},
		{"nobody", testBase, 2, "(uid=nobody)", 0, 0},
		{"no base", "", 2, "(uid=user1)", 1, 0},
		{"missing base", "ou=pets," + testBase, 2, "(objectClass=*)", 0, ldap.LDAPResultNoSuchObject},
		{"base outside", "dc=com", 2, "(objectClass=*)", 0, ldap.LDAPResultNoSuchObject},
	}
	for _, q := range tests {
		result, err := c.Search(request1(q.base, q.scope, q.filter))
		wantCode(t, q.name, err, q.code)
		if err == nil && len(result.Entries) != q.want {
			t.Errorf("%s: %d entries, want %d", q.name, len(result.Entries), q.want)
		}
	}
}

func TestSearchAttributes(t *testing.T) {
	s := startServer(t, 1, nil)
	c := dial(t, "ldaps://"+s.secure)
	c.Bind(person(0), "password0")
	names := func(attributes ...string) string {
		result, err := c.Search(request1(person(0), 0, "(objectClass=*)", attributes...))
		if err != nil || len(result.Entries) != 1 {
			t.Fatalf("%v: %v", attributes, err)
		}
		out := []string{}
		for _, a := range result.Entries[0].Attributes {
			out = append(out, a.Name)
		}
		return strings.Join(out, " ")
	}
	for _, c := range []struct {
		ask  []string
		want string
	}{
		{nil, "objectClass uid memberOf"},
		{[]string{"*"}, "objectClass uid memberOf"},
		{[]string{"+"}, "entryUUID"},
		{[]string{"*", "+"}, "objectClass uid memberOf entryUUID"},
		{[]string{"USERID", "entryuuid"}, "uid entryUUID"},
		{[]string{"1.1"}, ""},
		{[]string{"shoeSize"}, ""},
	} {
		if got := names(c.ask...); got != c.want {
			t.Errorf("asked for %v, got %q, want %q", c.ask, got, c.want)
		}
	}
}

func TestLimitsAndPages(t *testing.T) {
	s := startServer(t, 25, nil)
	c := dial(t, "ldaps://"+s.secure)
	c.Bind(person(0), "password0")

	limited := request1(testBase, 2, "(objectClass=person)")
	limited.SizeLimit = 10
	result, err := c.Search(limited)
	wantCode(t, "size limit", err, ldap.LDAPResultSizeLimitExceeded)
	if result == nil || len(result.Entries) != 10 {
		t.Errorf("size limit: %v", result)
	}
	exact := request1(testBase, 2, "(objectClass=person)")
	exact.SizeLimit = 25
	if result, err := c.Search(exact); err != nil || len(result.Entries) != 25 {
		t.Errorf("a size limit that just fits: %v", err)
	}

	for _, size := range []uint32{1, 7, 25, 26, 1000} {
		result, err := c.SearchWithPaging(request1(testBase, 2, "(objectClass=person)"), size)
		if err != nil {
			t.Errorf("pages of %d: %v", size, err)
			continue
		}
		seen := map[string]bool{}
		for _, e := range result.Entries {
			seen[e.DN] = true
		}
		if len(result.Entries) != 25 || len(seen) != 25 {
			t.Errorf("pages of %d: %d entries, %d different", size, len(result.Entries), len(seen))
		}
	}
}

func TestCompare(t *testing.T) {
	s := startServer(t, 2, nil)
	c := dial(t, "ldaps://"+s.secure)
	c.Bind(person(0), "password0")
	if ok, err := c.Compare(person(1), "uid", "USER1"); err != nil || !ok {
		t.Errorf("the same: %v, %v", ok, err)
	}
	if ok, err := c.Compare(person(1), "uid", "user2"); err != nil || ok {
		t.Errorf("different: %v, %v", ok, err)
	}
	_, err := c.Compare(person(1), "userPassword", "password1")
	wantCode(t, "a password", err, ldap.LDAPResultNoSuchAttribute)
}

func TestChangePassword(t *testing.T) {
	s := startServer(t, 2, nil)
	c := dial(t, "ldaps://"+s.secure)
	change := func(target, old, new string) error {
		_, err := c.PasswordModify(ldap.NewPasswordModifyRequest(target, old, new))
		return err
	}
	wantCode(t, "not signed in", change("", "password0", "next"), ldap.LDAPResultInsufficientAccessRights)
	c.Bind(person(0), "password0")
	wantCode(t, "without the old one", change("", "", "next"), ldap.LDAPResultUnwillingToPerform)
	wantCode(t, "without a new one", change("", "password0", ""), ldap.LDAPResultUnwillingToPerform)
	wantCode(t, "wrong old one", change("", "wrong", "next"), ldap.LDAPResultInvalidCredentials)
	wantCode(t, "somebody else's", change(person(1), "password1", "next"), ldap.LDAPResultInsufficientAccessRights)
	wantCode(t, "own", change(person(0), "password0", "next"), 0)
	wantCode(t, "the new one works", c.Bind(person(0), "next"), 0)
	wantCode(t, "the old one does not", c.Bind(person(0), "password0"), ldap.LDAPResultInvalidCredentials)
}

func TestReadOnly(t *testing.T) {
	logged := make(chan string, 10)
	s := startServer(t, 2, func(c *Config) { c.Log = func(m string, err error) { logged <- m + ": " + err.Error() } })
	c := dial(t, "ldaps://"+s.secure)
	modify := ldap.NewModifyRequest(person(0), nil)
	modify.Replace("uid", []string{"root"})
	wantCode(t, "modify without signing in", c.Modify(modify), ldap.LDAPResultInsufficientAccessRights)
	c.Bind(person(0), "password0")
	wantCode(t, "modify", c.Modify(modify), ldap.LDAPResultUnwillingToPerform)
	add := ldap.NewAddRequest("uid=new,"+testBase, nil)
	add.Attribute("uid", []string{"new"})
	wantCode(t, "add", c.Add(add), ldap.LDAPResultUnwillingToPerform)
	wantCode(t, "rename", c.ModifyDN(ldap.NewModifyDNRequest(person(0), "uid=root", true, "")), ldap.LDAPResultUnwillingToPerform)
	//What goes wrong inside is for the log, not for the client
	err := c.Del(ldap.NewDelRequest(person(1), nil))
	wantCode(t, "delete", err, ldap.LDAPResultOther)
	if err != nil && strings.Contains(err.Error(), "disk") {
		t.Errorf("the client was told %v", err)
	}
	if line := <-logged; !strings.Contains(line, "disk is full") {
		t.Errorf("logged %q", line)
	}
}

func TestServerInformation(t *testing.T) {
	s := startServer(t, 1, nil)
	c := dial(t, "ldap://"+s.plain)
	for _, ask := range [][]string{nil, {"*", "+"}, {"+"}, {"namingContexts"}} {
		result, err := c.Search(request1("", 0, "(objectClass=*)", ask...))
		if err != nil || len(result.Entries) != 1 || result.Entries[0].GetAttributeValue("namingContexts") != testBase {
			t.Errorf("asked for %v: %v, %v", ask, result, err)
		}
	}
	result, err := c.Search(request1("cn=Subschema", 0, "(objectClass=subschema)", "attributeTypes", "objectClasses"))
	if err != nil || len(result.Entries) != 1 || len(result.Entries[0].GetAttributeValues("attributeTypes")) != len(attributeTypes) {
		t.Errorf("schema: %v", err)
	}
}

func TestCriticalControl(t *testing.T) {
	s := startServer(t, 1, nil)
	c := dial(t, "ldaps://"+s.secure)
	c.Bind(person(0), "password0")
	q := request1(testBase, 2, "(objectClass=*)")
	q.Controls = []ldap.Control{ldap.NewControlString("1.2.3.4", true, "")}
	_, err := c.Search(q)
	wantCode(t, "critical", err, ldap.LDAPResultUnavailableCriticalExtension)
	q.Controls = []ldap.Control{ldap.NewControlString("1.2.3.4", false, "")}
	_, err = c.Search(q)
	wantCode(t, "not critical", err, 0)
}

// exchange sends raw octets and returns everything until the server hangs up
func exchange(t *testing.T, address string, send []byte) []byte {
	t.Helper()
	raw, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	raw.Write(send)
	raw.SetReadDeadline(time.Now().Add(5 * time.Second))
	answer, err := io.ReadAll(raw)
	if err != nil && !strings.Contains(err.Error(), "reset") && !strings.Contains(err.Error(), "forcibly") && !strings.Contains(err.Error(), "aborted") {
		t.Errorf("the server did not hang up: %v", err)
	}
	return answer
}

func TestHostileConnections(t *testing.T) {
	s := startServer(t, 2, nil)
	for name, send := range map[string][]byte{
		"a web browser":     []byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"),
		"claims 4 GB":       {0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0},
		"too large":         tlv(idSequence, make([]byte, smallMessage+1)),
		"id 0":              tlv(idSequence, number(idInteger, 0), tlv(opUnbindRequest)),
		"negative id":       tlv(idSequence, number(idInteger, -1), tlv(opSearchRequest)),
		"unknown operation": tlv(idSequence, number(idInteger, 1), tlv(classApplication|constructed|30)),
		"empty search":      tlv(idSequence, number(idInteger, 1), tlv(opSearchRequest)),
		"empty bind":        tlv(idSequence, number(idInteger, 1), tlv(opBindRequest)),
		"bind with a rest":  tlv(idSequence, number(idInteger, 1), tlv(opBindRequest, number(idInteger, 3), text(idOctets, ""), text(classContext|0, ""), []byte{5, 0})),
	} {
		exchange(t, s.plain, send)
		if err := dial(t, "ldap://"+s.plain).Bind(person(0), "password0"); err != nil {
			t.Fatalf("after %q the server does not answer: %v", name, err)
		}
	}
	//A crash in the backend costs one connection
	s.backend.mu.Lock()
	s.backend.panics = true
	s.backend.mu.Unlock()
	exchange(t, s.plain, bindMessage(1, person(0), "x"))
	s.backend.mu.Lock()
	s.backend.panics = false
	s.backend.mu.Unlock()
	if err := dial(t, "ldap://"+s.plain).Bind(person(0), "password0"); err != nil {
		t.Errorf("after a crash the server does not answer: %v", err)
	}
}

func TestSlowClientsAreDropped(t *testing.T) {
	old := anonymousTimeout
	anonymousTimeout = 200 * time.Millisecond
	s := startServer(t, 1, nil)
	t.Cleanup(func() { s.Close(); anonymousTimeout = old })
	started := time.Now()
	exchange(t, s.plain, []byte{0x30, 0x20, 2})
	if waited := time.Since(started); waited > 3*time.Second {
		t.Errorf("dropped after %v", waited)
	}
}

func TestConnectionLimitPerAddress(t *testing.T) {
	s := startServer(t, 1, nil)
	open := []net.Conn{}
	defer func() {
		for _, c := range open {
			c.Close()
		}
	}()
	refused := false
	for i := 0; i < maxConnectionsPerIP+5; i++ {
		c, err := net.Dial("tcp", s.plain)
		if err != nil {
			t.Fatal(err)
		}
		open = append(open, c)
	}
	//The ones over the limit are closed at once, the others stay open
	last := open[len(open)-1]
	last.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := last.Read(make([]byte, 1)); err != nil && !errors.Is(err, errTimeout(err)) {
		refused = true
	}
	if !refused {
		t.Error("nobody was refused")
	}
	s.mu.Lock()
	n := s.perIP["127.0.0.1"]
	s.mu.Unlock()
	if n > maxConnectionsPerIP {
		t.Errorf("%d connections of one address", n)
	}
}

// errTimeout returns err when it is a timeout, else something it is not
func errTimeout(err error) error {
	var n net.Error
	if errors.As(err, &n) && n.Timeout() {
		return err
	}
	return errMalformed
}

func TestBlockedAddress(t *testing.T) {
	s := startServer(t, 1, func(c *Config) { c.AllowIP = func(ip string) bool { return ip != "127.0.0.1" } })
	if answer := exchange(t, s.plain, bindMessage(1, person(0), "password0")); len(answer) != 0 {
		t.Errorf("a blocked address got % x", answer)
	}
}

func TestDisconnect(t *testing.T) {
	s := startServer(t, 2, nil)
	a, b := dial(t, "ldaps://"+s.secure), dial(t, "ldaps://"+s.secure)
	a.Bind(person(0), "password0")
	b.Bind(person(1), "password1")
	s.Disconnect(func(who Identity) bool { return who.AuthzID() == "dn:"+person(0) })
	if _, err := a.Search(request1(testBase, 2, "(objectClass=*)")); err == nil {
		t.Error("the closed session still answers")
	}
	if _, err := b.Search(request1(testBase, 2, "(objectClass=*)")); err != nil {
		t.Errorf("the other session: %v", err)
	}
}

func TestCloseEndsEverything(t *testing.T) {
	s := startServer(t, 1, nil)
	c := dial(t, "ldaps://"+s.secure)
	c.Bind(person(0), "password0")
	done := make(chan bool)
	go func() { s.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Close does not return")
	}
	if _, err := net.DialTimeout("tcp", s.plain, time.Second); err == nil {
		t.Error("the port is still open")
	}
}
