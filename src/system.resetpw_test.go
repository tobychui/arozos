package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/auth"
	db "imuslab.com/arozos/mod/database"
)

// The reset key is the password of the account, so guessing it must not be
// faster here than on the login page
func TestResetKeyIsThrottled(t *testing.T) {
	t.Chdir(t.TempDir())
	database, err := db.NewDatabase(filepath.Join(t.TempDir(), "test.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	previous := authAgent
	authAgent = auth.NewAuthenticationAgent("testsession", []byte("supersecretkey1234567890"), database, false, nil)
	t.Cleanup(func() {
		authAgent.Close()
		database.Close()
		authAgent = previous
	})
	for _, name := range []string{"alice", "bob"} {
		if err := authAgent.CreateUserAccount(name, "right-key", []string{"user"}); err != nil {
			t.Fatal(err)
		}
	}
	try := func(username string, key string) string {
		form := url.Values{"username": {username}, "rkey": {key}}
		r := httptest.NewRequest(http.MethodPost, "/system/reset/validateResetKey", strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		system_resetpw_validateResetKeyHandler(w, r)
		return w.Body.String()
	}

	if got := try("alice", "right-key"); !strings.Contains(got, "OK") {
		t.Errorf("the right key: %s", got)
	}
	for _, name := range []string{"alice", "nobody"} {
		if got := try(name, "wrong"); !strings.Contains(got, "Invalid Password Reset Key") {
			t.Errorf("a wrong key for %s: %s", name, got)
		}
		for _, key := range []string{"wrong", "right-key"} {
			if got := try(name, key); !strings.Contains(got, "too many attempts") {
				t.Errorf("%s after a wrong key for %s: %s", key, name, got)
			}
		}
	}
	if got := try("bob", "right-key"); !strings.Contains(got, "OK") {
		t.Errorf("the attempts of others keep bob out: %s", got)
	}
}
