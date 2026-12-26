package agi

import (
	"errors"
	"net/http"
	"testing"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/permission"
	user "imuslab.com/arozos/mod/user"
)

// fakeAccounts is an accountStore with passwords kept in a map
type fakeAccounts struct {
	passwords map[string]string
	checkErr  error //returned by CheckPassword instead of comparing, when set
	changed   []string
}

func (f *fakeAccounts) UserExists(username string) bool { _, ok := f.passwords[username]; return ok }

func (f *fakeAccounts) CheckPassword(username, password string, r *http.Request) error {
	if f.checkErr != nil {
		return f.checkErr
	}
	if pw, ok := f.passwords[username]; !ok || pw != password {
		return auth.ErrIncorrectPassword
	}
	return nil
}

func (f *fakeAccounts) ChangePassword(username, newPassword string) error {
	f.passwords[username] = newPassword
	f.changed = append(f.changed, username)
	return nil
}

func (f *fakeAccounts) ChangeOwnPassword(username, oldPassword, newPassword string, r *http.Request) error {
	if err := f.CheckPassword(username, oldPassword, r); err != nil {
		return err
	}
	return f.ChangePassword(username, newPassword)
}

func newAccountVM(t *testing.T, admin bool, store accountStore) *otto.Otto {
	t.Helper()
	u := &user.User{Username: "alice"}
	if admin {
		u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
	}
	vm := otto.New()
	minimalGateway().injectAccountFunctions(vm, u, store, nil)
	return vm
}

// runCatching runs a statement and returns the name of the error it threw, or "ok"
func runCatching(t *testing.T, vm *otto.Otto, code string) string {
	t.Helper()
	val, err := vm.Run(`var r = "ok"; try { ` + code + `; } catch (e) { r = e.name + ": " + e.message; } r;`)
	if err != nil {
		t.Fatalf("%s: %v", code, err)
	}
	s, _ := val.ToString()
	return s
}

func TestChangeUserPassword(t *testing.T) {
	tests := []struct {
		name     string
		admin    bool
		checkErr error
		code     string
		want     string
		changed  string //account whose password should now be "new"
	}{
		{"own with current", false, nil, `changeUserPassword("alice", "new", "a-pw")`, "ok", "alice"},
		{"own wrong current", false, nil, `changeUserPassword("alice", "new", "nope")`, "AGIError: the current password is incorrect", ""},
		{"own without current", false, nil, `changeUserPassword("alice", "new")`, "AGIError: the current password is incorrect", ""},
		{"admin still needs own current", true, nil, `changeUserPassword("alice", "new")`, "AGIError: the current password is incorrect", ""},
		{"throttled", false, errors.New("too many attempts, try again in 4 seconds"), `changeUserPassword("alice", "new", "a-pw")`, "AGIError: too many attempts, try again in 4 seconds", ""},
		{"someone else", false, nil, `changeUserPassword("bob", "new")`, "PermissionDenied: Permission Denied: changing another user's password requires admin permission", ""},
		{"someone else with their password", false, nil, `changeUserPassword("bob", "new", "b-pw")`, "PermissionDenied: Permission Denied: changing another user's password requires admin permission", ""},
		{"admin sets another", true, nil, `changeUserPassword("bob", "new")`, "ok", "bob"},
		{"admin unknown user", true, nil, `changeUserPassword("carol", "new")`, "AGIError: user carol does not exist", ""},
		{"empty new password", true, nil, `changeUserPassword("bob", "")`, "AGIError: the new password cannot be empty", ""},
		{"no username", true, nil, `changeUserPassword()`, "AGIError: username is undefined", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			store := &fakeAccounts{passwords: map[string]string{"alice": "a-pw", "bob": "b-pw"}, checkErr: tc.checkErr}
			vm := newAccountVM(t, tc.admin, store)
			if got := runCatching(t, vm, tc.code); got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
			if tc.changed == "" {
				if len(store.changed) != 0 {
					t.Errorf("passwords changed: %v", store.changed)
				}
				return
			}
			if len(store.changed) != 1 || store.changed[0] != tc.changed || store.passwords[tc.changed] != "new" {
				t.Errorf("changed %v, passwords %v", store.changed, store.passwords)
			}
		})
	}
}

func TestChangeUserPasswordWithoutAccounts(t *testing.T) {
	vm := newAccountVM(t, true, nil)
	if got := runCatching(t, vm, `changeUserPassword("alice", "new", "old")`); got != "AGIError: accounts are not available here" {
		t.Errorf("got %q", got)
	}
}

func TestNewAccountGroup(t *testing.T) {
	tests := []struct {
		name     string
		fallback func() string
		given    string
		want     string
	}{
		{"named", func() string { return "default" }, "staff", "staff"},
		{"registration default", func() string { return "default" }, "", "default"},
		{"no default known", nil, "", ""},
		{"no default known, named", nil, "staff", "staff"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			g := minimalGateway()
			g.Option.DefaultUserGroup = tc.fallback
			if got := g.newAccountGroup(tc.given); got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}
