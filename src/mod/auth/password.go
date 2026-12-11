package auth

import (
	"errors"
	"fmt"
	"net/http"
)

/*
	Password changes outside the login page

	CheckPassword verifies a user's current password before an account change
	(the Terminal's passwd). It counts a wrong guess like a failed login, so
	the same back off applies to both ways of guessing.

	ChangePassword stores a new password and tells OnPasswordChanged, which
	main points at the cluster identity origin.
*/

// ErrIncorrectPassword is returned by CheckPassword for a wrong password
var ErrIncorrectPassword = errors.New("incorrect password")

// CheckPassword returns nil when password is the user's password. With a
// request, failed attempts are throttled per user and address like logins.
func (a *AuthAgent) CheckPassword(username string, password string, r *http.Request) error {
	throttle := r != nil && a.ExpDelayHandler != nil
	if throttle {
		if ok, wait := a.ExpDelayHandler.AllowImmediateAccess(username, r); !ok {
			a.ExpDelayHandler.AddUserRetrycount(username, r)
			return fmt.Errorf("too many attempts, try again in %d seconds", wait)
		}
	}
	if ok, _ := a.validateLogin(username, password); !ok {
		if throttle {
			a.ExpDelayHandler.AddUserRetrycount(username, r)
		}
		return ErrIncorrectPassword
	}
	if throttle {
		a.ExpDelayHandler.ResetUserRetryCount(username, r)
	}
	return nil
}

// ChangePassword sets a new password for an existing user, signs the user
// out of the switchable account pools and reports the change.
func (a *AuthAgent) ChangePassword(username string, newPassword string) error {
	if newPassword == "" {
		return errors.New("the password cannot be empty")
	}
	if username == "" || !a.UserExists(username) {
		return errors.New("user " + username + " does not exist")
	}
	hash := Hash(newPassword)
	if err := a.Database.Write("auth", "passhash/"+username, hash); err != nil {
		return err
	}
	if a.SwitchableAccountManager != nil {
		a.SwitchableAccountManager.ExpireUserFromAllSwitchableAccountPool(username)
	}
	if a.OnPasswordChanged != nil {
		a.OnPasswordChanged(username, hash)
	}
	return nil
}
