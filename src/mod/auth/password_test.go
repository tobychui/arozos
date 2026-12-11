package auth

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/auth/explogin"
)

func TestCheckPassword(t *testing.T) {
	a := newHashOnlyAgent(t)
	if err := a.SetPasswordHash("toby", Hash("secret")); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name     string
		user     string
		password string
		wantErr  error
	}{
		{"correct", "toby", "secret", nil},
		{"wrong", "toby", "Secret", ErrIncorrectPassword},
		{"empty", "toby", "", ErrIncorrectPassword},
		{"unknown user", "alice", "secret", ErrIncorrectPassword},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if err := a.CheckPassword(tc.user, tc.password, nil); !errors.Is(err, tc.wantErr) {
				t.Errorf("CheckPassword = %v, want %v", err, tc.wantErr)
			}
		})
	}
}

// A wrong current password counts like a failed login from that address
func TestCheckPasswordThrottles(t *testing.T) {
	a := newHashOnlyAgent(t)
	a.ExpDelayHandler = explogin.NewExponentialLoginHandler(2, 10800)
	if err := a.SetPasswordHash("toby", Hash("secret")); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/", nil)

	for i := 0; i < 3; i++ {
		_ = a.CheckPassword("toby", "guess", r)
	}
	err := a.CheckPassword("toby", "secret", r)
	if err == nil || !strings.Contains(err.Error(), "too many attempts") {
		t.Fatalf("after failed guesses the right password went through: %v", err)
	}

	// another address is not held back
	other := httptest.NewRequest("GET", "/", nil)
	other.RemoteAddr = "198.51.100.7:4000"
	if err := a.CheckPassword("toby", "secret", other); err != nil {
		t.Errorf("other address: %v", err)
	}

	// a success clears the count
	a.ExpDelayHandler.ResetAllUserRetryCounter()
	if err := a.CheckPassword("toby", "secret", r); err != nil {
		t.Fatalf("after reset: %v", err)
	}
	if ok, _ := a.ExpDelayHandler.AllowImmediateAccess("toby", r); !ok {
		t.Errorf("a correct password left the user throttled")
	}
}

// The forward auth hook (cluster identity) decides like it does for logins
func TestCheckPasswordForwardAuth(t *testing.T) {
	a := newHashOnlyAgent(t)
	a.ForwardAuth = func(username, hash string) ForwardAuthResult {
		return ForwardAuthResult{Decided: true, Accepted: hash == Hash("remote")}
	}
	if err := a.CheckPassword("toby", "remote", nil); err != nil {
		t.Errorf("origin accepted the password but CheckPassword said %v", err)
	}
	if err := a.CheckPassword("toby", "local", nil); err == nil {
		t.Errorf("origin refused the password but CheckPassword accepted it")
	}
}

func TestChangePassword(t *testing.T) {
	a := newHashOnlyAgent(t)
	if err := a.SetPasswordHash("toby", Hash("old")); err != nil {
		t.Fatal(err)
	}
	var notified []string
	a.OnPasswordChanged = func(username, hash string) { notified = append(notified, username+"="+hash) }

	tests := []struct {
		name    string
		user    string
		pw      string
		wantErr bool
	}{
		{"empty password", "toby", "", true},
		{"unknown user", "alice", "x", true},
		{"empty user", "", "x", true},
		{"changes", "toby", "new pass", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := a.ChangePassword(tc.user, tc.pw)
			if (err != nil) != tc.wantErr {
				t.Fatalf("ChangePassword = %v, want error %v", err, tc.wantErr)
			}
		})
	}
	if !a.ValidateUsernameAndPassword("toby", "new pass") || a.ValidateUsernameAndPassword("toby", "old") {
		t.Errorf("the stored password did not change")
	}
	if len(notified) != 1 || notified[0] != "toby="+Hash("new pass") {
		t.Errorf("OnPasswordChanged calls = %v", notified)
	}
	if a.UserExists("alice") {
		t.Errorf("ChangePassword created an account")
	}
}
