package ldap

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	auth "imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
	"imuslab.com/arozos/mod/auth/ldap/ldapreader"
	"imuslab.com/arozos/mod/auth/oauth2/syncdb"
	reg "imuslab.com/arozos/mod/auth/register"
	db "imuslab.com/arozos/mod/database"
	permission "imuslab.com/arozos/mod/permission"
	storage "imuslab.com/arozos/mod/storage"
	"imuslab.com/arozos/mod/user"
)

// testDirectory has one password for everybody: "<name>-pw".
type testDirectory struct{ entries []*ldapserver.Entry }

func (d testDirectory) Bind(_ ldapserver.Client, name ldapserver.DN, password string) (ldapserver.Identity, error) {
	_, value, _ := strings.Cut(strings.Split(name.Key(), ",")[0], "=")
	if password == value+"-pw" {
		return testIdentity(name.String()), nil
	}
	return nil, ldapserver.Errorf(ldapserver.CodeInvalidCredentials, "wrong")
}
func (d testDirectory) Tree(ldapserver.Identity) (*ldapserver.Tree, error) {
	return ldapserver.NewTree(d.entries), nil
}
func (testDirectory) ChangePassword(ldapserver.Client, ldapserver.Identity, ldapserver.DN, string, string) error {
	return errors.New("no")
}
func (testDirectory) Delete(ldapserver.Client, ldapserver.Identity, ldapserver.DN) error {
	return errors.New("no")
}

type testIdentity string

func (i testIdentity) AuthzID() string { return "dn:" + string(i) }

// startDirectory serves people who are all in the group "staff". The cn of an
// entry is a full name, as in most directories, never the name to sign in
// with.
func startDirectory(t *testing.T, names ...string) string {
	t.Helper()
	base, _ := ldapserver.ParseDN("dc=home")
	people := base.Child("ou", "people")
	entries := []*ldapserver.Entry{
		{Name: base, Attributes: []ldapserver.Attribute{{Name: "objectClass", Values: []string{"dcObject"}}}},
		{Name: people, Attributes: []ldapserver.Attribute{{Name: "objectClass", Values: []string{"organizationalUnit"}}}},
	}
	for _, name := range names {
		entries = append(entries, &ldapserver.Entry{Name: people.Child("uid", name), Attributes: []ldapserver.Attribute{
			{Name: "objectClass", Values: []string{"person"}},
			{Name: "uid", Values: []string{name}},
			{Name: "cn", Values: []string{"Directory " + name}},
			{Name: "memberOf", Values: []string{"cn=staff,ou=groups,dc=home"}},
		}})
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := ldapserver.New(ldapserver.Config{Backend: testDirectory{entries}, BaseDN: "dc=home"})
	go server.Serve(listener, false)
	t.Cleanup(func() { server.Close() })
	return listener.Addr().String()
}

// newAccountHandler is a handler with real accounts and groups, using the
// directory at address.
func newAccountHandler(t *testing.T, address string) *ldapHandler {
	t.Helper()
	t.Chdir(t.TempDir()) // the sign in log is written below the working folder
	sysdb, err := db.NewDatabase("system.db", false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sysdb.Close)
	ag := auth.NewAuthenticationAgent("test", []byte("0123456789abcdef0123456789abcdef"), sysdb, false, nil)
	ph, err := permission.NewPermissionHandler(sysdb)
	if err != nil {
		t.Fatal(err)
	}
	ph.NewPermissionGroup("administrator", true, -1, []string{}, "Desktop")
	ph.NewPermissionGroup("staff", false, 1<<30, []string{}, "Desktop")
	pool, _ := storage.NewStoragePool(nil, "system")
	users, err := user.NewUserHandler(sysdb, ag, ph, pool, nil)
	if err != nil {
		t.Fatal(err)
	}
	register := reg.NewRegisterHandler(sysdb, ag, ph, reg.RegisterOptions{})
	if err := sysdb.NewTable("ldap"); err != nil {
		t.Fatal(err)
	}
	sysdb.Write("ldap", "enabled", "true")
	return &ldapHandler{
		ag:                ag,
		ldapreader:        ldapreader.NewLDAPReader("uid=reader,dc=home", "reader-pw", address, "ou=people,dc=home"),
		reg:               register,
		coredb:            sysdb,
		permissionHandler: ph,
		userHandler:       users,
		syncdb:            syncdb.NewSyncDB(),
	}
}

// signIn signs in on the LDAP page and returns the answer and whether the
// browser is now signed in.
func signIn(h *ldapHandler, username, password string) (map[string]string, bool) {
	form := url.Values{"username": {username}, "password": {password}}
	req := httptest.NewRequest(http.MethodPost, "/system/auth/ldap/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	h.HandleLogin(w, req)

	answer := map[string]string{}
	json.Unmarshal(w.Body.Bytes(), &answer)
	next := httptest.NewRequest(http.MethodGet, "/", nil)
	for _, c := range w.Result().Cookies() {
		next.AddCookie(c)
	}
	return answer, h.ag.CheckAuth(next)
}

// enroll signs in for the first time and sets the password, which makes the
// account.
func enroll(t *testing.T, h *ldapHandler, username string) {
	t.Helper()
	answer, _ := signIn(h, username, username+"-pw")
	page, err := url.Parse(answer["redirect"])
	if err != nil || page.Query().Get("authkey") == "" {
		t.Fatalf("first sign in of %s: %v", username, answer)
	}
	w := postForm(t, h.HandleSetPassword, url.Values{
		"username": {username}, "password": {"local password"}, "authkey": {page.Query().Get("authkey")},
	})
	if !h.ag.UserExists(username) {
		t.Fatalf("no account for %s: %s", username, w.Body.String())
	}
}

func groupsOf(h *ldapHandler, username string) []string {
	groups := []string{}
	h.coredb.Read("auth", "group/"+username, &groups)
	return groups
}

func TestDirectoryCannotOpenAnAccountItDidNotMake(t *testing.T) {
	h := newAccountHandler(t, startDirectory(t, "admin", "carol"))
	if err := h.ag.CreateUserAccount("admin", "local admin password", []string{"administrator"}); err != nil {
		t.Fatal(err)
	}

	answer, signedIn := signIn(h, "admin", "admin-pw")
	if signedIn || answer["error"] == "" || answer["redirect"] != "" {
		t.Fatalf("the directory's admin on the local admin: signed in %v, %v", signedIn, answer)
	}

	enroll(t, h, "carol")
	if !h.ag.IsLDAPAccount("carol") {
		t.Fatal("the account made from LDAP is not marked")
	}
	if answer, signedIn := signIn(h, "carol", "carol-pw"); !signedIn {
		t.Fatalf("carol cannot sign in again: %v", answer)
	}

	// The mark goes with the account: a later one of the name is local.
	if err := h.ag.UnregisterUser("carol"); err != nil {
		t.Fatal(err)
	}
	if h.ag.IsLDAPAccount("carol") {
		t.Fatal("the mark outlived the account")
	}
	if err := h.ag.CreateUserAccount("carol", "another password", []string{"administrator"}); err != nil {
		t.Fatal(err)
	}
	if answer, signedIn := signIn(h, "carol", "carol-pw"); signedIn {
		t.Fatalf("the directory's carol on a local carol: %v", answer)
	}
}

func TestSynchronizeLeavesOtherAccountsAlone(t *testing.T) {
	h := newAccountHandler(t, startDirectory(t, "admin", "carol"))
	if err := h.ag.CreateUserAccount("admin", "local admin password", []string{"administrator"}); err != nil {
		t.Fatal(err)
	}
	enroll(t, h, "carol")
	h.coredb.Write("auth", "group/carol", []string{"administrator"})

	if err := h.SynchronizeUserFromLDAP(); err != nil {
		t.Fatal(err)
	}
	if got := groupsOf(h, "admin"); !reflect.DeepEqual(got, []string{"administrator"}) {
		t.Errorf("the local admin is now in %v", got)
	}
	if got := groupsOf(h, "carol"); !reflect.DeepEqual(got, []string{"staff"}) {
		t.Errorf("carol is in %v, want the directory's staff", got)
	}

	// The local admin is not touched, so nothing stops them synchronizing,
	// although the directory's admin is no administrator.
	signedIn := httptest.NewRecorder()
	h.ag.LoginUserByRequest(signedIn, httptest.NewRequest(http.MethodPost, "/", nil), "admin", false)
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	for _, c := range signedIn.Result().Cookies() {
		req.AddCookie(c)
	}
	if ok, err := h.checkCurrUserAdmin(httptest.NewRecorder(), req); !ok || err != nil {
		t.Errorf("checkCurrUserAdmin = %v, %v", ok, err)
	}
}
