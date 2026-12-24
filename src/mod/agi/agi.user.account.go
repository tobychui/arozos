package agi

import (
	"errors"
	"net/http"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/info/logger"
	user "imuslab.com/arozos/mod/user"
)

/*
	Account functions that are not admin only

		changeUserPassword(username, newPassword, oldPassword)

	A user changes their own password with the current one (wrong guesses
	are throttled like logins); an administrator sets anyone else's without
	it. Throws AGIError, or PermissionDenied for someone else's account
	without admin rights; returns true. The password of an account that
	belongs to an ArozAD directory is changed there, which takes the current
	one: an administrator has to do it on the directory server.
*/

// accountStore is the part of the auth agent the account functions use
type accountStore interface {
	UserExists(username string) bool
	ChangePassword(username string, newPassword string) error
	ChangeOwnPassword(username string, oldPassword string, newPassword string, r *http.Request) error
}

// argString returns a string argument, or "" when it is missing
func argString(call otto.FunctionCall, i int) string {
	v := call.Argument(i)
	if v.IsUndefined() || v.IsNull() {
		return ""
	}
	s, err := v.ToString()
	if err != nil {
		return ""
	}
	return s
}

// newAccountGroup is the group createUser() gives a new account: the one the
// script named, else the default group of registration ("" when unknown)
func (g *Gateway) newAccountGroup(given string) string {
	if given != "" || g.Option == nil || g.Option.DefaultUserGroup == nil {
		return given
	}
	return g.Option.DefaultUserGroup()
}

func (g *Gateway) injectAccountFunctions(vm *otto.Otto, u *user.User, store accountStore, r *http.Request) {
	vm.Set("changeUserPassword", func(call otto.FunctionCall) otto.Value {
		target := argString(call, 0)
		newPassword := argString(call, 1)
		if target == "" {
			return g.RaiseError(vm, errNameAGI, errors.New("username is undefined"))
		}
		if newPassword == "" {
			return g.RaiseError(vm, errNameAGI, errors.New("the new password cannot be empty"))
		}
		if store == nil {
			return g.RaiseError(vm, errNameAGI, errors.New("accounts are not available here"))
		}
		if target == u.Username {
			if err := store.ChangeOwnPassword(target, argString(call, 2), newPassword, r); err != nil {
				if errors.Is(err, auth.ErrIncorrectPassword) {
					return g.RaiseError(vm, errNameAGI, errors.New("the current password is incorrect"))
				}
				return g.RaiseError(vm, errNameAGI, err)
			}
		} else {
			if !u.IsAdmin() {
				return g.RaiseError(vm, errNamePermission, errors.New("Permission Denied: changing another user's password requires admin permission"))
			}
			if !store.UserExists(target) {
				return g.RaiseError(vm, errNameAGI, errors.New("user "+target+" does not exist"))
			}
			if err := store.ChangePassword(target, newPassword); err != nil {
				return g.RaiseError(vm, errNameAGI, err)
			}
		}
		logger.PrintAndLog("AGI", u.Username+" changed the password of "+target, nil)
		return otto.TrueValue()
	})
}
