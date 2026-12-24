package ldapreader

import (
	"errors"
	"net"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
)

// openDirectory lets everybody read without signing in, as many LDAP servers
// do. A password must not count as right only because a search worked.
type openDirectory struct{ entries []*ldapserver.Entry }

func (d openDirectory) Bind(_ ldapserver.Client, name ldapserver.DN, password string) (ldapserver.Identity, error) {
	if name.Key() == "cn=reader,dc=home" && password == "reader-pw" || strings.HasPrefix(name.Key(), "uid=alice,") && password == "alice-pw" {
		return who(name.String()), nil
	}
	return nil, ldapserver.Errorf(ldapserver.CodeInvalidCredentials, "wrong")
}
func (d openDirectory) Tree(ldapserver.Identity) (*ldapserver.Tree, error) {
	return ldapserver.NewTree(d.entries), nil
}
func (openDirectory) ChangePassword(ldapserver.Client, ldapserver.Identity, ldapserver.DN, string, string) error {
	return errors.New("no")
}
func (openDirectory) Delete(ldapserver.Client, ldapserver.Identity, ldapserver.DN) error {
	return errors.New("no")
}

type who string

func (w who) AuthzID() string { return "dn:" + string(w) }

func startDirectory(t *testing.T) string {
	t.Helper()
	base, _ := ldapserver.ParseDN("dc=home")
	people := base.Child("ou", "people")
	entries := []*ldapserver.Entry{
		{Name: base, Attributes: []ldapserver.Attribute{{Name: "objectClass", Values: []string{"dcObject"}}}},
		{Name: people, Attributes: []ldapserver.Attribute{{Name: "objectClass", Values: []string{"organizationalUnit"}}}},
	}
	for _, name := range []string{"alice", "bob"} {
		entries = append(entries, &ldapserver.Entry{Name: people.Child("uid", name), Attributes: []ldapserver.Attribute{
			{Name: "objectClass", Values: []string{"person"}}, {Name: "uid", Values: []string{name}},
		}})
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := ldapserver.New(ldapserver.Config{Backend: openDirectory{entries}, BaseDN: "dc=home"})
	go server.Serve(listener, false)
	t.Cleanup(func() { server.Close() })
	return listener.Addr().String()
}

func TestAuthenticateNeedsTheRightPassword(t *testing.T) {
	reader := NewLDAPReader("cn=reader,dc=home", "reader-pw", startDirectory(t), "ou=people,dc=home")
	for _, c := range []struct {
		username, password string
		want               bool
	}{
		{"alice", "alice-pw", true},
		{"alice", "wrong", false},
		{"alice", "", false},
		{"", "alice-pw", false},
		{"bob", "alice-pw", false},
		{"nobody", "x", false},
		{"ALICE", "alice-pw", false},             //Another account for ArozOS
		{"alice,ou=people", "alice-pw", false},   //Must stay one name
		{"*", "alice-pw", false},                 //Not a pattern
		{"alice\x00", "alice-pw", false},         //Not cut off
		{"alice)(uid=*", "alice-pw", false},      //Not a filter
		{"x+uid=alice", "alice-pw", false},       //Not two values
		{" alice", "alice-pw", false},            //Not the same name
		{"alice\\,dc\\=home", "alice-pw", false}, //Already escaped
	} {
		got, err := reader.Authenticate(c.username, c.password)
		if err != nil {
			t.Errorf("%q with %q: %v", c.username, c.password, err)
		}
		if got != c.want {
			t.Errorf("%q with %q: %v, want %v", c.username, c.password, got, c.want)
		}
	}
}

func TestReadingUsers(t *testing.T) {
	address := startDirectory(t)
	reader := NewLDAPReader("cn=reader,dc=home", "reader-pw", address, "ou=people,dc=home")
	users, err := reader.GetAllUser()
	if err != nil || len(users) != 2 || Username(users[0]) != "alice" {
		t.Errorf("all users: %v, %v", users, err)
	}
	if user, err := reader.GetUser("bob"); err != nil || Username(user) != "bob" {
		t.Errorf("bob: %v, %v", user, err)
	}
	if _, err := reader.GetUser("nobody"); err == nil {
		t.Error("found nobody")
	}
	if _, err := NewLDAPReader("cn=reader,dc=home", "wrong", address, "ou=people,dc=home").GetAllUser(); !errors.Is(err, ErrBindRefused) {
		t.Errorf("wrong reader password: %v", err)
	}
	if _, err := NewLDAPReader("", "", "", "").Authenticate("alice", "x"); err == nil {
		t.Error("no server was no error")
	}
	//A server without TLS must not be talked to in clear text when TLS is set
	if ok, err := NewLDAPReaderWithOptions("cn=reader,dc=home", "reader-pw", address, "ou=people,dc=home", Options{Security: SecurityStartTLS}).Authenticate("alice", "alice-pw"); ok || err == nil {
		t.Errorf("StartTLS with a server without it: %v, %v", ok, err)
	}
}

func TestAddress(t *testing.T) {
	for _, c := range []struct{ server, security, host, addr string }{
		{"nas", SecurityNone, "nas", "nas:389"},
		{"nas", SecurityStartTLS, "nas", "nas:389"},
		{" nas ", SecurityLDAPS, "nas", "nas:636"},
		{"nas:3890", SecurityLDAPS, "nas", "nas:3890"},
		{"::1", SecurityNone, "::1", "[::1]:389"},
		{"[::1]:3890", SecurityNone, "::1", "[::1]:3890"},
	} {
		host, addr, err := NewLDAPReaderWithOptions("", "", c.server, "", Options{Security: c.security}).address()
		if err != nil || host != c.host || addr != c.addr {
			t.Errorf("%q with %s: %q %q %v", c.server, c.security, host, addr, err)
		}
	}
}
