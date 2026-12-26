package auth

import (
	"errors"
	"testing"
)

// directoryAgent is joined to a directory that has alice, and has an account
// toby of its own
func directoryAgent(t *testing.T) (*AuthAgent, map[string]string) {
	a := newHashOnlyAgent(t)
	for name, password := range map[string]string{"toby": "local", "alice": "last known"} {
		if err := a.SetPasswordHash(name, Hash(password)); err != nil {
			t.Fatal(err)
		}
	}
	directory := map[string]string{"alice": "secret"}
	a.ManagedByDirectory = func(username string) bool { return username == "alice" }
	a.DirectoryAuth = func(username, password string) ForwardAuthResult {
		want, ok := directory[username]
		if !ok {
			return ForwardAuthResult{}
		}
		return ForwardAuthResult{Decided: true, Accepted: want == password, Reason: "wrong"}
	}
	a.DirectoryPassword = func(username, oldPassword, newPassword string) (bool, error) {
		if _, ok := directory[username]; !ok {
			return false, nil
		}
		if newPassword == "weak" {
			return true, errors.New("too weak")
		}
		directory[username] = newPassword
		return true, nil
	}
	return a, directory
}

func TestDirectoryDecidesEveryWayToSignIn(t *testing.T) {
	a, _ := directoryAgent(t)
	for _, c := range []struct {
		username, password string
		want               bool
	}{
		{"alice", "secret", true},
		{"alice", "last known", false},
		{"toby", "local", true},
		{"toby", "secret", false},
		{"nobody", "secret", false},
	} {
		login, _ := a.validateLogin(c.username, c.password)
		fileServer, _ := a.ValidateUsernameAndPasswordWithReason(c.username, c.password)
		check := a.CheckPassword(c.username, c.password, nil) == nil
		if login != c.want || fileServer != c.want || check != c.want || a.ValidateUsernameAndPassword(c.username, c.password) != c.want {
			t.Errorf("%s with %q: login %v, file server %v, check %v, want %v", c.username, c.password, login, fileServer, check, c.want)
		}
	}
}

func TestChangeOwnPassword(t *testing.T) {
	a, directory := directoryAgent(t)
	changed := []string{}
	a.OnPasswordChanged = func(username, hash string) { changed = append(changed, username) }

	if err := a.ChangeOwnPassword("alice", "wrong", "next", nil); !errors.Is(err, ErrIncorrectPassword) {
		t.Errorf("wrong old password: %v", err)
	}
	if err := a.ChangeOwnPassword("alice", "secret", "", nil); err == nil {
		t.Error("an empty password was accepted")
	}
	if err := a.ChangeOwnPassword("alice", "secret", "weak", nil); err == nil || err.Error() != "too weak" {
		t.Errorf("refused by the directory: %v", err)
	}
	if err := a.ChangeOwnPassword("alice", "secret", "next", nil); err != nil || directory["alice"] != "next" {
		t.Errorf("in the directory: %v, %v", err, directory)
	}
	if err := a.ChangeOwnPassword("toby", "local", "next", nil); err != nil || !a.ValidateUsernameAndPassword("toby", "next") {
		t.Errorf("on this server: %v", err)
	}
	if len(changed) != 2 || changed[0] != "alice" || changed[1] != "toby" {
		t.Errorf("told about %v", changed)
	}
	if err := a.ChangePassword("alice", "x"); !errors.Is(err, ErrManagedByDirectory) {
		t.Errorf("resetting a password of the directory: %v", err)
	}
	if err := a.ChangePassword("toby", "x"); err != nil {
		t.Errorf("resetting a password of this server: %v", err)
	}
}
