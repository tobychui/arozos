package auth

// An account made by signing in on the LDAP page is marked. The directory
// may only sign in to, and change the groups of, an account it made: an entry
// that happens to carry the name of another account gets nothing.

// ldapAccountKey starts the key of a mark in the auth table.
const ldapAccountKey = "ldap/"

// MarkLDAPAccount records that the account was made from an LDAP entry.
func (a *AuthAgent) MarkLDAPAccount(username string) error {
	return a.Database.Write("auth", ldapAccountKey+username, true)
}

// IsLDAPAccount reports whether the account was made from an LDAP entry.
func (a *AuthAgent) IsLDAPAccount(username string) bool {
	return a.Database.KeyExists("auth", ldapAccountKey+username)
}

// forgetLDAPAccount removes the mark, so that a later account of the same
// name does not inherit it.
func (a *AuthAgent) forgetLDAPAccount(username string) {
	a.Database.Delete("auth", ldapAccountKey+username)
}
