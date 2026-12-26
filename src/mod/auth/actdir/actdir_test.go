package actdir

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-ldap/ldap/v3"
	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
	"imuslab.com/arozos/mod/database"
)

// testAccounts are the accounts of a server kept in memory
type testAccounts struct {
	mu     sync.Mutex
	m      *Manager
	hashes map[string]string
	groups map[string][]string
	known  []Group
	files  map[string]bool
}

func (a *testAccounts) ListUsers() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	list := []string{}
	for name := range a.hashes {
		list = append(list, name)
	}
	sort.Strings(list)
	return list
}
func (a *testAccounts) UserExists(name string) bool { return a.PasswordHash(name) != "" }
func (a *testAccounts) CheckPassword(name, password string) bool {
	return a.PasswordHash(name) == auth.Hash(password)
}
func (a *testAccounts) ChangePassword(name, password string) error {
	if password == "forbidden" {
		return errors.New("not this one")
	}
	a.SetPasswordHash(name, auth.Hash(password))
	a.m.PasswordChanged(name)
	return nil
}
func (a *testAccounts) Email(name string) string {
	if name == "alice" {
		return "alice@example.com"
	}
	return ""
}
func (a *testAccounts) Groups(name string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.groups[name]
}
func (a *testAccounts) ListGroups() []Group {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]Group{}, a.known...)
}
func (a *testAccounts) PasswordHash(name string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.hashes[name]
}
func (a *testAccounts) SetPasswordHash(name, hash string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.hashes[name] = hash
	return nil
}
func (a *testAccounts) SetGroups(name string, groups []string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.groups[name] = groups
	return nil
}
func (a *testAccounts) DeleteUser(name string) error {
	a.mu.Lock()
	delete(a.hashes, name)
	delete(a.groups, name)
	a.mu.Unlock()
	a.m.AccountRemoved(name)
	return nil
}
func (a *testAccounts) HasFiles(name string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.files[name]
}
func (a *testAccounts) add(name, password string, groups ...string) {
	a.SetGroups(name, groups)
	a.SetPasswordHash(name, auth.Hash(password))
}

type testHost struct {
	*Manager
	*testAccounts
	opt    Option
	folder string
}

func TestMain(m *testing.M) {
	listenHost = "127.0.0.1"
	os.Exit(m.Run())
}

// newHost makes a server with the groups administrator, family and guests
func newHost(t *testing.T, change func(*Option)) *testHost {
	t.Helper()
	folder := t.TempDir()
	db, err := database.NewDatabase(filepath.Join(folder, "test.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	h := &testHost{folder: folder, testAccounts: &testAccounts{
		hashes: map[string]string{}, groups: map[string][]string{}, files: map[string]bool{},
		known: []Group{{"administrator", true}, {"family", false}, {"guests", false}},
	}}
	h.opt = Option{Accounts: h.testAccounts, Database: db, Folder: filepath.Join(folder, "actdir"), HostName: "My NAS"}
	if change != nil {
		change(&h.opt)
	}
	h.start(t)
	t.Cleanup(func() { h.Manager.Close(); db.Close() })
	return h
}

func (h *testHost) start(t *testing.T) {
	t.Helper()
	m, err := New(h.opt)
	if err != nil {
		t.Fatal(err)
	}
	h.Manager, h.testAccounts.m = m, m
}

var givenPorts sync.Map

// freePort returns a port nothing listens on. The system may name the same one
// twice in a row, so the ones given out before are left out.
func freePort(t *testing.T) int {
	t.Helper()
	for {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := l.Addr().(*net.TCPAddr).Port
		l.Close()
		if _, given := givenPorts.LoadOrStore(port, true); !given {
			return port
		}
	}
}

// newDirectoryHost makes a directory server with a few people
func newDirectoryHost(t *testing.T) *testHost {
	t.Helper()
	h := newHost(t, nil)
	h.add("admin", "admin-pw", "administrator")
	h.add("alice", "alice-pw", "family", "guests")
	h.add("bob", "bob-pw", "guests")
	var err error
	for try := 0; try < 5; try++ {
		err = h.SetServer(ServerSettings{Enabled: true, Domain: "home.example", Address: "127.0.0.1", PlainPort: freePort(t), SecurePort: freePort(t)})
		if !isProblem(err, "portbusy") { //Another program was faster
			break
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func (h *testHost) dial(t *testing.T) *ldap.Conn {
	t.Helper()
	settings, _, _ := h.Server()
	h.Manager.mu.Lock()
	print := fingerprint(h.certs.authority)
	h.Manager.mu.Unlock()
	conn, err := dialDirectory([]string{fmt.Sprintf("127.0.0.1:%d", settings.SecurePort)}, print)
	if err != nil {
		t.Fatal(err)
	}
	c := ldap.NewConn(conn, true)
	c.Start()
	c.SetTimeout(10 * time.Second)
	t.Cleanup(func() { c.Close() })
	return c
}

func find(t *testing.T, c *ldap.Conn, filter string) []*ldap.Entry {
	t.Helper()
	result, err := c.Search(ldap.NewSearchRequest("dc=home,dc=example", 2, 0, 0, 0, false, filter, []string{"*", "+"}, nil))
	if err != nil {
		t.Fatalf("%s: %v", filter, err)
	}
	return result.Entries
}

const (
	aliceDN = "uid=alice,ou=people,dc=home,dc=example"
	bobDN   = "uid=bob,ou=people,dc=home,dc=example"
	adminDN = "uid=admin,ou=people,dc=home,dc=example"
)

func isProblem(err error, key string) bool {
	var p *Problem
	return errors.As(err, &p) && p.Key == key
}

func wantProblem(t *testing.T, what string, err error, key string) {
	t.Helper()
	if !isProblem(err, key) {
		t.Errorf("%s: %v, want the problem %q", what, err, key)
	}
}

func TestDirectoryForApps(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	dn, password, err := h.NewApp("Nextcloud")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.NewApp("nextcloud"); !isProblem(err, "servicetaken") {
		t.Errorf("the same name again: %v", err)
	}
	c := h.dial(t)
	if err := c.Bind(dn, password); err != nil {
		t.Fatal(err)
	}
	people := find(t, c, "(objectClass=inetOrgPerson)")
	if len(people) != 3 {
		t.Fatalf("%d people", len(people))
	}
	numbers := map[string]bool{}
	for _, e := range people {
		for _, name := range []string{"uid", "cn", "sn", "uidNumber", "gidNumber", "homeDirectory", "entryUUID"} {
			if e.GetAttributeValue(name) == "" {
				t.Errorf("%s has no %s", e.DN, name)
			}
		}
		numbers[e.GetAttributeValue("uidNumber")] = true
	}
	if len(numbers) != 3 {
		t.Errorf("people share numbers: %v", numbers)
	}
	alice := find(t, c, "(&(objectClass=posixAccount)(uid=alice))")[0]
	if alice.GetAttributeValue("mail") != "alice@example.com" {
		t.Errorf("mail %q", alice.GetAttributeValue("mail"))
	}
	family := find(t, c, "(&(objectClass=posixGroup)(cn=family))")[0]
	if family.GetAttributeValue("gidNumber") != alice.GetAttributeValue("gidNumber") {
		t.Error("the first group is not the primary one")
	}
	if got := family.GetAttributeValues("memberUid"); !reflect.DeepEqual(got, []string{"alice"}) {
		t.Errorf("members of family: %v", got)
	}
	guests := find(t, c, "(member="+bobDN+")")
	if len(guests) != 1 || guests[0].GetAttributeValue("cn") != "guests" || len(guests[0].GetAttributeValues("member")) != 2 {
		t.Errorf("groups of bob: %v", guests)
	}
	if got := find(t, c, "(memberOf=cn=guests,ou=groups,dc=home,dc=example)"); len(got) != 2 {
		t.Errorf("%d people are guests", len(got))
	}
	for _, e := range find(t, c, "(objectClass=*)") {
		for _, a := range e.Attributes {
			for _, value := range a.Values {
				for _, secret := range []string{"alice-pw", h.PasswordHash("alice"), password, hashServicePassword(password)} {
					if strings.Contains(value, secret) {
						t.Errorf("%s of %s gives away a password", a.Name, e.DN)
					}
				}
			}
		}
	}
	services := h.Services()
	if len(services) != 1 || services[0].LastUsed == 0 || services[0].LastIP != "127.0.0.1" {
		t.Errorf("services: %+v", services)
	}

	//Withdrawing it ends what is open
	if err := h.RemoveService("NEXTCLOUD"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Search(ldap.NewSearchRequest("dc=home,dc=example", 2, 0, 0, 0, false, "(uid=*)", nil, nil)); err == nil {
		t.Error("a withdrawn account still reads")
	}
	if err := h.dial(t).Bind(dn, password); !ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
		t.Errorf("a withdrawn account signs in: %v", err)
	}
}

func TestDirectoryForPeople(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	c := h.dial(t)
	if err := c.Bind(aliceDN, "alice-pw"); err != nil {
		t.Fatal(err)
	}
	if people := find(t, c, "(objectClass=person)"); len(people) != 1 || people[0].DN != aliceDN {
		t.Errorf("alice sees %v", people)
	}
	groups := find(t, c, "(objectClass=posixGroup)")
	if len(groups) != 2 {
		t.Errorf("alice sees %d groups", len(groups))
	}
	for _, g := range groups {
		if got := g.GetAttributeValues("memberUid"); !reflect.DeepEqual(got, []string{"alice"}) {
			t.Errorf("alice sees the members %v", got)
		}
	}
	admin := h.dial(t)
	if err := admin.Bind("uid=ADMIN,ou=people,dc=home,dc=example", "admin-pw"); err != nil {
		t.Fatal(err)
	}
	if people := find(t, admin, "(objectClass=person)"); len(people) != 3 {
		t.Errorf("the administrator sees %d people", len(people))
	}
	//A name from another branch is not a person
	for _, name := range []string{"cn=alice,ou=people,dc=home,dc=example", "uid=alice,ou=groups,dc=home,dc=example", "uid=alice,dc=home,dc=example", "dc=home,dc=example", "uid=alice,ou=people,dc=com"} {
		if err := h.dial(t).Bind(name, "alice-pw"); !ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
			t.Errorf("%s: %v", name, err)
		}
	}
	//Somebody removed sees nothing any more
	h.DeleteUser("alice")
	if _, err := c.Search(ldap.NewSearchRequest("dc=home,dc=example", 2, 0, 0, 0, false, "(uid=*)", nil, nil)); err == nil {
		t.Error("a removed account still reads")
	}
}

// The list of accounts is kept for a moment, which must not turn away
// somebody whose account was only just made
func TestNewAccountSignsInAtOnce(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	c := h.dial(t)
	if err := c.Bind(aliceDN, "alice-pw"); err != nil {
		t.Fatal(err)
	}
	h.add("carol", "carol-pw", "family")
	if err := c.Bind("uid=carol,ou=people,dc=home,dc=example", "carol-pw"); err != nil {
		t.Fatal(err)
	}
	if found := find(t, c, "(uid=carol)"); len(found) != 1 {
		t.Errorf("%d entries, want 1", len(found))
	}
}

func TestPasswordChangeInDirectory(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	c, other := h.dial(t), h.dial(t)
	if c.Bind(aliceDN, "alice-pw") != nil || other.Bind(aliceDN, "alice-pw") != nil {
		t.Fatal("bind")
	}
	change := func(target, old, new string) error {
		_, err := c.PasswordModify(ldap.NewPasswordModifyRequest(target, old, new))
		return err
	}
	if err := change(bobDN, "bob-pw", "x"); !ldap.IsErrorWithCode(err, ldap.LDAPResultInsufficientAccessRights) {
		t.Errorf("somebody else's: %v", err)
	}
	if err := change("", "wrong", "x"); !ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
		t.Errorf("wrong old password: %v", err)
	}
	if err := change("", "alice-pw", "forbidden"); err == nil || !strings.Contains(err.Error(), "not this one") {
		t.Errorf("a password the server refuses: %v", err)
	}
	if err := change("", "alice-pw", "next"); err != nil {
		t.Fatal(err)
	}
	if !h.CheckPassword("alice", "next") {
		t.Error("the password did not change")
	}
	if _, err := c.WhoAmI(nil); err != nil {
		t.Errorf("the session that changed it was closed: %v", err)
	}
	if _, err := other.WhoAmI(nil); err == nil {
		t.Error("the other session goes on with the old password")
	}
}

func TestGuessingIsSlowedDown(t *testing.T) {
	h := newDirectoryHost(t)
	for i := 0; i <= freeAttempts; i++ {
		if err := h.dial(t).Bind(aliceDN, "wrong"); !ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if err := h.dial(t).Bind(aliceDN, "alice-pw"); !ldap.IsErrorWithCode(err, ldap.LDAPResultBusy) {
		t.Errorf("after many wrong passwords: %v", err)
	}
	if err := h.dial(t).Bind(bobDN, "bob-pw"); err != nil {
		t.Errorf("somebody else: %v", err)
	}
	base := time.Now()
	now = func() time.Time { return base.Add(10 * time.Second) }
	defer func() { now = time.Now }()
	if err := h.dial(t).Bind(aliceDN, "alice-pw"); err != nil {
		t.Errorf("after the wait: %v", err)
	}
}

func TestThrottle(t *testing.T) {
	base := time.Now()
	moment := base
	now = func() time.Time { return moment }
	defer func() { now = time.Now }()
	th := newThrottle()
	for i := 0; i < 100; i++ {
		th.failed("a")
		if wait := th.wait("a"); i < freeAttempts && wait != 0 || i >= freeAttempts && wait <= 0 || wait > longestWait {
			t.Fatalf("after %d wrong ones: wait %v", i+1, wait)
		}
	}
	moment = base.Add(forgetAfter + time.Second)
	if th.wait("a") != 0 {
		t.Error("never forgiven")
	}
	th.failed("a")
	if th.wait("a") != 0 {
		t.Error("old attempts still count")
	}
	for i := 0; i < maxThrottled+100; i++ {
		th.failed(fmt.Sprint(i))
	}
	if len(th.records) > maxThrottled {
		t.Errorf("%d records", len(th.records))
	}
}

func TestBlockedAddressMaySignInNowhere(t *testing.T) {
	t.Parallel()
	blocked := false
	h := newHost(t, func(o *Option) { o.AllowIP = func(string) bool { return !blocked } })
	h.add("admin", "admin-pw", "administrator")
	if err := h.SetServer(ServerSettings{Enabled: true, Domain: "home.example", SecurePort: freePort(t)}); err != nil {
		t.Fatal(err)
	}
	c := h.dial(t)
	blocked = true
	if err := c.Bind(adminDN, "admin-pw"); err == nil {
		t.Error("a blocked address signed in")
	}
}

func TestIDsStay(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	ids := func() map[string]string {
		c := h.dial(t)
		if err := c.Bind(adminDN, "admin-pw"); err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for _, e := range find(t, c, "(|(uid=*)(objectClass=posixGroup))") {
			out[e.DN] = e.GetAttributeValue("uidNumber") + "/" + e.GetAttributeValue("gidNumber") + "/" + e.GetAttributeValue("entryUUID")
		}
		return out
	}
	before := ids()
	h.Manager.Close()
	h.start(t)
	if after := ids(); !reflect.DeepEqual(before, after) {
		t.Errorf("ids changed with a restart:\n%v\n%v", before, after)
	}
	h.DeleteUser("alice")
	h.add("alice", "x", "family")
	h.add("carol", "x", "family")
	after := ids()
	for name, id := range after {
		if name != aliceDN && !strings.Contains(name, "carol") {
			if before[name] != id {
				t.Errorf("%s changed from %s to %s", name, before[name], id)
			}
			continue
		}
		for other, old := range before {
			if strings.Split(old, "/")[0] == strings.Split(id, "/")[0] {
				t.Errorf("%s got the number of %s", name, other)
			}
		}
	}
}

func TestNamesThatDifferInCaseOnly(t *testing.T) {
	t.Parallel()
	h := newDirectoryHost(t)
	if _, err := h.Contents(); err != nil { //bob gets his id
		t.Fatal(err)
	}
	h.add("Bob", "other-pw", "administrator")
	h.refresh()
	contents, err := h.Contents()
	if err != nil || contents.People != 3 || contents.Groups != 3 || !reflect.DeepEqual(contents.Hidden, []string{"Bob"}) {
		t.Errorf("contents: %+v, %v", contents, err)
	}
	if err := h.dial(t).Bind("uid=Bob,ou=people,dc=home,dc=example", "other-pw"); err == nil {
		t.Error("Bob signed in as bob")
	}
	if err := h.dial(t).Bind("uid=Bob,ou=people,dc=home,dc=example", "bob-pw"); err != nil {
		t.Errorf("bob in other letters: %v", err)
	}
}

func TestCertificates(t *testing.T) {
	defer func() { now = time.Now }()
	folder := t.TempDir()
	first, err := loadCertificates(folder, "home.example", "nas.example.com")
	if err != nil {
		t.Fatal(err)
	}
	served, _ := first.current()
	if err := served.Leaf.VerifyHostname("nas.example.com"); err != nil {
		t.Error(err)
	}
	if served.Leaf.VerifyHostname("127.0.0.1") != nil || served.Leaf.IsCA || len(served.Certificate) != 2 {
		t.Error("the certificate is not made as it should")
	}
	again, err := loadCertificates(folder, "home.example", "nas.example.com")
	if err != nil {
		t.Fatal(err)
	}
	if kept, _ := again.current(); fingerprint(kept.Leaf) != fingerprint(served.Leaf) {
		t.Error("a good certificate was replaced")
	}
	moved, err := loadCertificates(folder, "home.example", "10.1.2.3")
	if err != nil {
		t.Fatal(err)
	}
	fresh, _ := moved.current()
	if fresh.Leaf.VerifyHostname("10.1.2.3") != nil {
		t.Error("the new address is not in the certificate")
	}
	if fingerprint(moved.authority) != fingerprint(first.authority) {
		t.Error("the authority changed with the address")
	}
	start := time.Now()
	now = func() time.Time { return start.Add(serverCertLife) }
	if renewed, err := moved.current(); err != nil || fingerprint(renewed.Leaf) == fingerprint(fresh.Leaf) || !renewed.Leaf.NotAfter.After(now()) {
		t.Errorf("not renewed: %v", err)
	}
	//A damaged authority must not be replaced silently
	os.WriteFile(filepath.Join(folder, authorityFile), []byte("broken"), 0600)
	if _, err := loadCertificates(folder, "home.example", ""); err == nil {
		t.Error("a damaged authority was accepted")
	}
}

func TestServerSettings(t *testing.T) {
	t.Parallel()
	h := newHost(t, nil)
	if settings, running, _ := h.Server(); settings.Domain != "my-nas"+domainSuffix || running || settings.Enabled {
		t.Errorf("fresh: %+v", settings)
	}
	good := ServerSettings{Enabled: true, Domain: "home.example", SecurePort: freePort(t)}
	for key, change := range map[string]func(*ServerSettings){
		"domain":     func(s *ServerSettings) { s.Domain = "home,dc=evil" },
		"address":    func(s *ServerSettings) { s.Address = "nas:636" },
		"port":       func(s *ServerSettings) { s.SecurePort = 70000 },
		"secureport": func(s *ServerSettings) { s.SecurePort = 0 },
		"sameport":   func(s *ServerSettings) { s.PlainPort = s.SecurePort },
	} {
		bad := good
		change(&bad)
		wantProblem(t, key, h.SetServer(bad), key)
	}
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	taken := good
	taken.PlainPort = busy.Addr().(*net.TCPAddr).Port
	wantProblem(t, "a port in use", h.SetServer(taken), "portbusy")
	if _, running, p := h.Server(); running || p == nil {
		t.Error("the failure is not shown")
	}
	if err := h.SetServer(good); err != nil {
		t.Errorf("after a failure: %v", err)
	}
	if _, running, p := h.Server(); !running || p != nil {
		t.Errorf("not running: %v", p)
	}
	if _, err := h.Certificate(); err != nil {
		t.Error(err)
	}
}

func TestSuggestedDomain(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"My ArOZ": "my-aroz", "": "home", "陳": "home", "--a--": "a", "nas.local": "nas-local",
		strings.Repeat("a", 100): strings.Repeat("a", 40),
	} {
		got := suggestDomain(in)
		if got != want+domainSuffix || !validDomain(got) {
			t.Errorf("%q: %q, want %q", in, got, want+domainSuffix)
		}
	}
}

func TestSealer(t *testing.T) {
	t.Parallel()
	folder := t.TempDir()
	a, err := loadSealer(folder)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := a.seal("secret")
	if err != nil || strings.Contains(sealed, "secret") {
		t.Fatal(sealed, err)
	}
	b, _ := loadSealer(folder)
	if got, err := b.open(sealed); err != nil || got != "secret" {
		t.Errorf("%q, %v", got, err)
	}
	for _, bad := range []string{"x", "AAAA", sealed[:len(sealed)-6] + "AAAAAA"} {
		if _, err := b.open(bad); err == nil {
			t.Errorf("%q was opened", bad)
		}
	}
	other, _ := loadSealer(t.TempDir())
	if _, err := other.open(sealed); err == nil {
		t.Error("opened with another key")
	}
}

func TestServiceNames(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]bool{
		"Nextcloud": true, "My second NAS": true, "a,b=c+d": true, "陳的伺服器": true, "": false, " x": false, "a\nb": false, "a/b": false,
		strings.Repeat("a", 65): false, "\xff": false,
	} {
		if validServiceName(name) != want {
			t.Errorf("%q: want %v", name, want)
		}
	}
	//Odd names still sign in
	h := newDirectoryHost(t)
	dn, password, err := h.NewApp(`a,ou=people+x="y"`)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.dial(t).Bind(dn, password); err != nil {
		t.Errorf("%s: %v", dn, err)
	}
	if _, err := ldapserver.ParseDN(dn); err != nil {
		t.Error(err)
	}
}
