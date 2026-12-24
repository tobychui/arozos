package actdir

import (
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/auth/ldap/ldapreader"
)

// joinedPair returns a directory server and a server joined to it, which has
// an administrator called root
func joinedPair(t *testing.T, choice MemberChoice) (directory, member *testHost) {
	t.Helper()
	directory = newDirectoryHost(t)
	member = newHost(t, nil)
	member.add("root", "root-pw", "administrator")
	join(t, directory, member, choice)
	return directory, member
}

func join(t *testing.T, directory, member *testHost, choice MemberChoice) {
	t.Helper()
	code, err := directory.NewJoinCode("Second NAS")
	if err != nil {
		t.Fatal(err)
	}
	if err := member.Join(code, choice); err != nil {
		t.Fatal(err)
	}
}

// forget drops what the member remembers of earlier answers
func (h *testHost) forget() {
	h.member.mu.Lock()
	h.member.good, h.member.bad = map[string]remembered{}, map[string]time.Time{}
	h.member.downUntil = time.Time{}
	h.member.mu.Unlock()
}

func (h *testHost) signs(t *testing.T, username, password string, want auth.ForwardAuthResult) {
	t.Helper()
	h.forget()
	got := h.SignIn(username, password)
	if got.Decided != want.Decided || got.Accepted != want.Accepted || want.Reason != "" && !strings.Contains(got.Reason, want.Reason) {
		t.Errorf("%s with %q: %+v, want %+v", username, password, got, want)
	}
}

var (
	yes       = auth.ForwardAuthResult{Decided: true, Accepted: true}
	undecided = auth.ForwardAuthResult{}
)

func no(reason string) auth.ForwardAuthResult {
	return auth.ForwardAuthResult{Decided: true, Reason: reason}
}

func TestSignInOnJoinedServer(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{DefaultGroup: "guests"})
	m.signs(t, "alice", "wrong", no(reasonWrong))
	if m.UserExists("alice") {
		t.Fatal("a wrong password made an account")
	}
	m.signs(t, "alice", "alice-pw", yes)
	if !m.Managed("alice") || !reflect.DeepEqual(m.Groups("alice"), []string{"family", "guests"}) {
		t.Errorf("alice: managed %v, groups %v", m.Managed("alice"), m.Groups("alice"))
	}
	m.signs(t, "nobody", "x", no(reasonWrong))
	m.signs(t, "Alice", "alice-pw", no(reasonWrong)) //Another spelling would be another account
	m.signs(t, "root", "root-pw", undecided)
	m.signs(t, "root", "wrong", undecided)
	m.signs(t, "alice", "", undecided)
	m.signs(t, "../alice", "alice-pw", undecided)
	m.signs(t, "*", "alice-pw", undecided)

	//Administrators of the directory are ordinary people here
	m.signs(t, "admin", "admin-pw", yes)
	if !reflect.DeepEqual(m.Groups("admin"), []string{"guests"}) {
		t.Errorf("admin got the groups %v", m.Groups("admin"))
	}
}

func TestAdministratorsWhenAllowed(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{AllowAdmins: true})
	m.signs(t, "admin", "admin-pw", yes)
	if !reflect.DeepEqual(m.Groups("admin"), []string{"administrator"}) {
		t.Errorf("groups %v", m.Groups("admin"))
	}
	//Taking it back works at once
	if err := m.SetMember(MemberChoice{DefaultGroup: "guests"}, m.Member().Addresses); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(m.Groups("admin"), []string{"guests"}) {
		t.Errorf("groups after taking it back: %v", m.Groups("admin"))
	}
}

func TestGroupChoice(t *testing.T) {
	t.Parallel()
	ours := []Group{{"administrator", true}, {"family", false}, {"staff", false}}
	for _, c := range []struct {
		name   string
		choice MemberChoice
		theirs []string
		want   []string
	}{
		{"same name", MemberChoice{}, []string{"family", "guests"}, []string{"family"}},
		{"mapped", MemberChoice{Groups: map[string]string{"guests": "staff"}}, []string{"family", "guests"}, []string{"family", "staff"}},
		{"switched off", MemberChoice{Groups: map[string]string{"family": ""}}, []string{"family"}, []string{}},
		{"twice the same", MemberChoice{Groups: map[string]string{"a": "staff", "b": "staff"}}, []string{"a", "b"}, []string{"staff"}},
		{"admin by name", MemberChoice{}, []string{"administrator"}, []string{}},
		{"admin by mapping", MemberChoice{Groups: map[string]string{"family": "administrator"}}, []string{"family"}, []string{}},
		{"admin by default", MemberChoice{DefaultGroup: "administrator"}, []string{"x"}, []string{}},
		{"admin allowed", MemberChoice{AllowAdmins: true}, []string{"administrator"}, []string{"administrator"}},
		{"default", MemberChoice{DefaultGroup: "staff"}, []string{"x"}, []string{"staff"}},
		{"default only without others", MemberChoice{DefaultGroup: "staff"}, []string{"family"}, []string{"family"}},
		{"default that is gone", MemberChoice{DefaultGroup: "old"}, nil, []string{}},
	} {
		if got := c.choice.groupsFor(c.theirs, ours); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestPeopleWithoutGroupStayOut(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{Groups: map[string]string{"guests": ""}})
	m.signs(t, "bob", "bob-pw", no("none of your groups"))
	if m.UserExists("bob") {
		t.Error("bob got an account")
	}
	m.signs(t, "alice", "alice-pw", yes)
}

func TestDirectoryAway(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	settings, _, _ := d.Server()
	off := settings
	off.Enabled = false
	if err := d.SetServer(off); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "alice", "alice-pw", yes)
	//From here on it is known to be away, so nobody has to wait for it
	started := time.Now()
	for _, c := range []struct {
		name, password string
		want           bool
	}{{"alice", "alice-pw", true}, {"alice", "wrong", false}, {"bob", "bob-pw", false}} {
		got := m.SignIn(c.name, c.password)
		if !got.Decided || got.Accepted != c.want || !c.want && got.Reason != reasonAway {
			t.Errorf("%s with %q: %+v", c.name, c.password, got)
		}
	}
	if waited := time.Since(started); waited > time.Second {
		t.Errorf("waited %v", waited)
	}
	if got := m.SignIn("root", "root-pw"); got.Decided {
		t.Errorf("an account of this server: %+v", got)
	}
	if err := m.Sync(); !isProblem(err, "unreachable") {
		t.Errorf("sync: %v", err)
	}
	if !m.UserExists("alice") {
		t.Fatal("alice was removed while the directory was away")
	}
	if s := m.Member(); s.Error == nil || s.Error.Key != "unreachable" {
		t.Errorf("the failure is not shown: %+v", s.Error)
	}
	if _, err := m.Manager.ChangePassword("alice", "alice-pw", "next"); !isProblem(err, "away") {
		t.Errorf("changing the password: %v", err)
	}

	if err := d.SetServer(settings); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "bob", "bob-pw", yes)
}

func TestPasswords(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)

	//Changed in the directory
	d.ChangePassword2("alice", "second")
	m.signs(t, "alice", "alice-pw", no(reasonWrong))
	m.signs(t, "alice", "second", yes)

	//Changed here
	if handled, err := m.Manager.ChangePassword("root", "root-pw", "x"); handled || err != nil {
		t.Errorf("an account of this server: %v, %v", handled, err)
	}
	if _, err := m.Manager.ChangePassword("alice", "wrong", "x"); !isProblem(err, "oldpassword") {
		t.Errorf("wrong password: %v", err)
	}
	if _, err := m.Manager.ChangePassword("alice", "second", "forbidden"); !isProblem(err, "refused") || !strings.Contains(err.Error(), "not this one") {
		t.Errorf("a password the directory refuses: %v", err)
	}
	if handled, err := m.Manager.ChangePassword("alice", "second", "third"); !handled || err != nil {
		t.Fatalf("%v, %v", handled, err)
	}
	if !d.CheckPassword("alice", "third") || !m.CheckPassword("alice", "third") {
		t.Error("the password did not change on both")
	}
	m.signs(t, "alice", "third", yes)
}

// ChangePassword2 is the one of the accounts, which the manager's hides
func (h *testHost) ChangePassword2(name, password string) {
	h.testAccounts.ChangePassword(name, password)
}

func TestAccountsFollowTheDirectory(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	m.signs(t, "bob", "bob-pw", yes)
	d.SetGroups("alice", []string{"guests"})
	d.DeleteUser("bob")
	d.refresh()
	if err := m.Sync(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(m.Groups("alice"), []string{"guests"}) {
		t.Errorf("groups of alice: %v", m.Groups("alice"))
	}
	if m.UserExists("bob") || !m.UserExists("root") {
		t.Errorf("bob exists: %v, root exists: %v", m.UserExists("bob"), m.UserExists("root"))
	}

	//Another bob must not get the files of the first
	d.add("bob", "new-bob", "guests")
	d.refresh()
	m.signs(t, "bob", "new-bob", no("earlier account called bob"))
	if m.UserExists("bob") {
		t.Fatal("the new bob got the account")
	}
	if err := m.Release("alice"); !isProblem(err, "notheld") {
		t.Errorf("release of an account in use: %v", err)
	}
	if err := m.Release("bob"); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "bob", "new-bob", yes)

	//Replaced between two syncs
	d.DeleteUser("bob")
	d.add("bob", "third-bob", "guests")
	d.refresh()
	m.signs(t, "bob", "third-bob", no("earlier account called bob"))
	if m.UserExists("bob") {
		t.Error("the account of the second bob is still there")
	}
}

func TestRemovedHereComesBack(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	m.files["alice"] = true
	m.DeleteUser("alice")
	if s := m.Member(); len(s.Accounts) != 1 || s.Accounts[0].State != stateHeld {
		t.Errorf("accounts: %+v", s.Accounts)
	}
	m.signs(t, "alice", "alice-pw", yes)
}

func TestFilesOfAnOldAccount(t *testing.T) {
	t.Parallel()
	d := newDirectoryHost(t)
	m := newHost(t, nil)
	m.add("root", "root-pw", "administrator")
	m.files["alice"] = true
	join(t, d, m, MemberChoice{})
	m.signs(t, "alice", "alice-pw", no("earlier account called alice"))
	m.signs(t, "alice", "alice-pw", no("earlier account called alice"))
	if err := m.Release("alice"); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "alice", "alice-pw", yes)
}

func TestAccountsOfThisServerWin(t *testing.T) {
	t.Parallel()
	d := newDirectoryHost(t)
	m := newHost(t, nil)
	m.add("admin", "local-pw", "administrator")
	m.add("alice", "local-pw", "family")
	m.add("BOB", "local-pw", "family")
	code, err := d.NewJoinCode("Second NAS")
	if err != nil {
		t.Fatal(err)
	}
	preview, err := m.LookAt(code)
	if err != nil || preview.People != 3 || !reflect.DeepEqual(preview.Both, []string{"admin", "alice"}) || !reflect.DeepEqual(preview.Groups, []string{"administrator", "family", "guests"}) {
		t.Errorf("preview %+v, %v", preview, err)
	}
	if err := m.Join(code, MemberChoice{}); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "alice", "alice-pw", undecided)
	m.signs(t, "bob", "bob-pw", no("already has an account called BOB"))
	if both := m.Member().Both; !reflect.DeepEqual(both, []string{"admin", "alice"}) {
		t.Errorf("both: %v", both)
	}

	wantProblem(t, "an administrator", m.Adopt("admin"), "adoptadmin")
	wantProblem(t, "somebody the directory does not know", m.Adopt("BOB"), "notthere")
	wantProblem(t, "nobody", m.Adopt("nobody"), "notlocal")
	if err := m.Adopt("alice"); err != nil {
		t.Fatal(err)
	}
	if m.CheckPassword("alice", "local-pw") {
		t.Error("the old password still works while the directory is away")
	}
	m.signs(t, "alice", "local-pw", no(reasonWrong))
	m.signs(t, "alice", "alice-pw", yes)
	if both := m.Member().Both; !reflect.DeepEqual(both, []string{"admin"}) {
		t.Errorf("both after handing over: %v", both)
	}
	if err := m.Sync(); err != nil || !m.UserExists("admin") || !m.UserExists("BOB") {
		t.Errorf("accounts of this server were touched: %v", err)
	}
}

func TestJoinCodesWorkOnce(t *testing.T) {
	d := newDirectoryHost(t)
	a, b := newHost(t, nil), newHost(t, nil)
	code, err := d.NewJoinCode("NAS")
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Join("  "+code[:40]+"\r\n "+code[40:]+"\n", MemberChoice{}); err != nil {
		t.Fatal(err)
	}
	wantProblem(t, "the same code again", b.Join(code, MemberChoice{}), "usedcode")
	_, err = b.LookAt(code)
	wantProblem(t, "looking at a used code", err, "usedcode")
	if s := d.Services(); len(s) != 1 || s[0].Expires != 0 {
		t.Errorf("services %+v", s)
	}

	old, _ := d.NewJoinCode("Too late")
	start := time.Now()
	now = func() time.Time { return start.Add(joinCodeLife + time.Minute) }
	defer func() { now = time.Now }()
	wantProblem(t, "an old code", b.Join(old, MemberChoice{}), "usedcode")
	if s := d.Services(); len(s) != 1 {
		t.Errorf("the unused code is still listed: %+v", s)
	}
}

func TestDamagedJoinCodes(t *testing.T) {
	t.Parallel()
	good := joinCode{Domain: "home.example", Addresses: []string{"127.0.0.1:636"}, Fingerprint: strings.Repeat("ab", 32), Service: "x", Password: "y"}
	if _, err := parseJoinCode(good.String()); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*joinCode){
		"domain":     func(c *joinCode) { c.Domain = "home,dc=x" },
		"no address": func(c *joinCode) { c.Addresses = nil },
		"address":    func(c *joinCode) { c.Addresses = []string{"a b:636"} },
		"port":       func(c *joinCode) { c.Addresses = []string{"nas:99999"} },
		"path":       func(c *joinCode) { c.Addresses = []string{"nas/x:636"} },
		"many": func(c *joinCode) {
			c.Addresses = make([]string, 0)
			c.Addresses = append(c.Addresses, strings.Split(strings.Repeat("a:1,", 40), ",")...)
		},
		"fingerprint":  func(c *joinCode) { c.Fingerprint = "" },
		"fingerprint2": func(c *joinCode) { c.Fingerprint = strings.Repeat("zz", 32) },
		"service":      func(c *joinCode) { c.Service = "" },
		"password":     func(c *joinCode) { c.Password = "" },
	} {
		bad := good
		change(&bad)
		if _, err := parseJoinCode(bad.String()); !isProblem(err, "badcode") {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, text := range []string{"", "x", joinCodePrefix, joinCodePrefix + "!!", joinCodePrefix + "bnVsbA", good.String()[:50], good.String() + strings.Repeat("A", maxJoinCode)} {
		if _, err := parseJoinCode(text); !isProblem(err, "badcode") {
			t.Errorf("%.30q: %v", text, err)
		}
	}
}

func TestOnlyTheRightServer(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	//Another directory server at the same address, with the same people
	impostor := newDirectoryHost(t)
	impostor.add("alice", "stolen", "administrator")
	d.Manager.Close()
	settings, _, _ := impostor.Server()
	config := *m.member.current()
	config.Addresses = []string{fmt.Sprintf("127.0.0.1:%d", settings.SecurePort)}
	m.member.use(&config)
	if got := m.SignIn("alice", "stolen"); got.Accepted {
		t.Error("another server let somebody in")
	}
	if err := m.Sync(); !isProblem(err, "wrongserver") {
		t.Errorf("sync: %v", err)
	}
}

func TestRemovedFromTheDirectory(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	if err := d.RemoveService("Second NAS"); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "alice", "alice-pw", no(reasonRemoved))
	m.signs(t, "root", "root-pw", undecided)
	wantProblem(t, "sync", m.Sync(), "removed")
	if !m.UserExists("alice") {
		t.Error("the account is gone")
	}
	if err := m.Leave(false, "root"); err != nil {
		t.Fatal(err)
	}
	m.signs(t, "alice", "alice-pw", undecided)
	if !m.CheckPassword("alice", "alice-pw") {
		t.Error("the kept account lost its password")
	}
}

func TestLeaving(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	m.signs(t, "bob", "bob-pw", yes)
	wantProblem(t, "removing yourself", m.Leave(true, "alice"), "leaveself")
	if err := m.Leave(true, "root"); err != nil {
		t.Fatal(err)
	}
	if got := m.ListUsers(); !reflect.DeepEqual(got, []string{"root"}) {
		t.Errorf("left are %v", got)
	}
	if len(d.Services()) != 0 {
		t.Error("the directory server still lists it")
	}
	if m.Member() != nil || m.Managed("alice") {
		t.Error("still joined")
	}
	wantProblem(t, "leaving twice", m.Leave(false, "root"), "notjoined")
	join(t, d, m, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
}

func TestJoinedStaysJoinedAfterRestart(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{Groups: map[string]string{"family": "guests"}})
	m.signs(t, "alice", "alice-pw", yes)
	m.Manager.Close()
	m.start(t)
	if !m.Managed("alice") {
		t.Error("alice is no longer managed")
	}
	m.signs(t, "bob", "bob-pw", yes)
	if s := m.Member(); s.Groups["family"] != "guests" || s.Service != "Second NAS" {
		t.Errorf("%+v", s)
	}
	//The password of the service account must not lie around readable
	sealed := m.member.current().Password
	if plain, err := m.sealer.open(sealed); err != nil || strings.Contains(sealed, plain) {
		t.Errorf("sealed: %v", err)
	}
}

func TestNoCircles(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	wantProblem(t, "a joined server as directory server", m.SetServer(ServerSettings{Enabled: true, Domain: "x.example", SecurePort: freePort(t)}), "joined")
	code, _ := d.NewJoinCode("itself")
	wantProblem(t, "a directory server joining", d.Join(code, MemberChoice{}), "offering")
	wantProblem(t, "joining twice", m.Join(code, MemberChoice{}), "alreadyjoined")
	inCluster := newHost(t, func(o *Option) { o.ClusterOrigin = func() string { return "main" } })
	wantProblem(t, "a cluster member", inCluster.Join(code, MemberChoice{}), "cluster")
	wantProblem(t, "an unknown group", newHost(t, nil).Join(code, MemberChoice{DefaultGroup: "x"}), "unknowngroup")
	wantProblem(t, "an admin group", newHost(t, nil).Join(code, MemberChoice{DefaultGroup: "administrator"}), "admingroup")
}

// Guessing over a joined server must not lock its real owner out there
func TestGuessingOverAJoinedServer(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{})
	for i := 0; i < freeAttempts*3; i++ {
		m.signs(t, "alice", fmt.Sprintf("guess %d", i), no(reasonWrong))
	}
	m.signs(t, "alice", "alice-pw", yes)
}

func TestManySignInsAtOnce(t *testing.T) {
	t.Parallel()
	_, m := joinedPair(t, MemberChoice{})
	var wait sync.WaitGroup
	for i := 0; i < 200; i++ {
		wait.Add(1)
		go func(i int) {
			defer wait.Done()
			name, password := "alice", "alice-pw"
			if i%2 == 1 {
				name, password = "bob", "bob-pw"
			}
			if got := m.SignIn(name, password); !got.Accepted {
				t.Errorf("%s: %+v", name, got)
			}
			if got := m.SignIn(name, fmt.Sprint(i)); got.Accepted {
				t.Errorf("%s got in with a wrong password", name)
			}
		}(i)
	}
	wait.Wait()
}

func TestEmptyListRemovesNobody(t *testing.T) {
	t.Parallel()
	d, m := joinedPair(t, MemberChoice{})
	m.signs(t, "alice", "alice-pw", yes)
	d.testAccounts.mu.Lock()
	d.testAccounts.hashes = map[string]string{}
	d.testAccounts.mu.Unlock()
	d.refresh()
	if err := m.Sync(); err == nil {
		t.Error("an empty directory was believed")
	}
	if !m.UserExists("alice") {
		t.Error("alice was removed")
	}
}

func TestDatabaseHasNoReadableSecrets(t *testing.T) {
	t.Parallel()
	d := newDirectoryHost(t)
	_, password, err := d.NewApp("App")
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := d.opt.Database.ListTable(table)
	for _, row := range rows {
		if strings.Contains(string(row[1]), password) {
			t.Errorf("%s holds the password", row[0])
		}
	}
	if _, err := filepath.Glob(filepath.Join(d.opt.Folder, "*")); err != nil {
		t.Error(err)
	}
}

// Servers with an older ArozOS can use the directory through their LDAP page
func TestLDAPPageOfOtherServers(t *testing.T) {
	t.Parallel()
	d := newDirectoryHost(t)
	dn, password, err := d.NewApp("Old NAS")
	if err != nil {
		t.Fatal(err)
	}
	settings, _, _ := d.Server()
	reader := ldapreader.NewLDAPReader(dn, password, fmt.Sprintf("127.0.0.1:%d", settings.PlainPort), "ou=people,dc=home,dc=example")
	users, err := reader.GetAllUser()
	if err != nil || len(users) != 3 {
		t.Errorf("%d users, %v", len(users), err)
	}
	for password, want := range map[string]bool{"alice-pw": true, "wrong": false} {
		if ok, err := reader.Authenticate("alice", password); ok != want || err != nil {
			t.Errorf("%q: %v, %v", password, ok, err)
		}
	}
}
