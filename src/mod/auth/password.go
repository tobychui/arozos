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

	ChangeOwnPassword is for somebody who knows their current password. When
	the account belongs to the directory this server is joined to, the
	password is changed there.

	ChangePassword stores a new password without asking for the old one and
	tells OnPasswordChanged, which main points at the cluster identity
	origin.
*/

// ErrManagedByDirectory is returned by ChangePassword for an account whose
// password is kept by a directory server
var ErrManagedByDirectory = errors.New("this account belongs to a directory, its password can only be reset on the directory server")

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

// ChangeOwnPassword checks the current password like CheckPassword and then
// replaces it.
func (a *AuthAgent) ChangeOwnPassword(username string, oldPassword string, newPassword string, r *http.Request) error {
	if newPassword == "" {
		return errors.New("the password cannot be empty")
	}
	if err := a.CheckPassword(username, oldPassword, r); err != nil {
		return err
	}
	if a.DirectoryPassword != nil {
		if handled, err := a.DirectoryPassword(username, oldPassword, newPassword); err != nil {
			return err
		} else if handled {
			a.passwordChanged(username, Hash(newPassword))
			return nil
		}
	}
	return a.ChangePassword(username, newPassword)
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
	if a.ManagedByDirectory != nil && a.ManagedByDirectory(username) {
		return ErrManagedByDirectory
	}
	hash := Hash(newPassword)
	if err := a.Database.Write("auth", "passhash/"+username, hash); err != nil {
		return err
	}
	a.passwordChanged(username, hash)
	return nil
}

func (a *AuthAgent) passwordChanged(username string, hash string) {
	if a.SwitchableAccountManager != nil {
		a.SwitchableAccountManager.ExpireUserFromAllSwitchableAccountPool(username)
	}
	if a.OnPasswordChanged != nil {
		a.OnPasswordChanged(username, hash)
	}
}
