package actdir

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"time"

	"github.com/go-ldap/ldap/v3"
	"imuslab.com/arozos/mod/auth/actdir/ldapserver"

	"imuslab.com/arozos/mod/info/logger"
)

/*
	client.go

	How a joined server talks to its directory server: always encrypted, only
	to the server whose certificate was in the join code, and first of all as
	its own service account, which tells the directory that a joined server
	is asking.
*/

const (
	dialTimeout = 4 * time.Second
	askTimeout  = 10 * time.Second
	pageSize    = 500
)

var (
	errRefused = errors.New("the name or password is wrong")
	errRemoved = errors.New("the directory server does not know this server any more")
)

// account is somebody in the directory
type account struct {
	Name   string
	UUID   string
	Groups []string
}

type link struct {
	*ldap.Conn
	base ldapserver.DN
}

// dialDirectory tries all addresses at once and takes the first that proves
// to be the right server
func dialDirectory(addresses []string, print string) (*tls.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
	defer cancel()
	type outcome struct {
		conn net.Conn
		err  error
	}
	results := make(chan outcome, len(addresses))
	for _, address := range addresses {
		go func(address string) {
			dialer := tls.Dialer{NetDialer: &net.Dialer{}, Config: pinned(print)}
			conn, err := dialer.DialContext(ctx, "tcp", address)
			results <- outcome{conn, err}
		}(address)
	}
	var failure error
	for i := range addresses {
		r := <-results
		if r.err == nil {
			go func(left int) {
				for ; left > 0; left-- {
					if other := <-results; other.conn != nil {
						other.conn.Close()
					}
				}
			}(len(addresses) - i - 1)
			return r.conn.(*tls.Conn), nil
		}
		//Another server at the address says more than "timeout" elsewhere
		if failure == nil || errors.Is(r.err, errWrongServer) {
			failure = r.err
		}
	}
	return nil, failure
}

// openLink connects and signs in with the service account
func openLink(domain string, addresses []string, print, service, password string) (*link, error) {
	conn, err := dialDirectory(addresses, print)
	if err != nil {
		return nil, err
	}
	l := &link{Conn: ldap.NewConn(conn, true), base: baseName(domain)}
	l.Start()
	l.SetTimeout(askTimeout)
	if err := l.Bind(serviceName(l.base, service).String(), password); err != nil {
		l.Close()
		if ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
			return nil, errRemoved
		}
		return nil, err
	}
	return l, nil
}

func (l *link) person(username string) ldapserver.DN {
	return l.base.Child("ou", "people").Child("uid", username)
}

// signIn continues as a user
func (l *link) signIn(username, password string) error {
	err := l.Bind(l.person(username).String(), password)
	if ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
		return errRefused
	}
	return err
}

func (l *link) read(entry *ldap.Entry) account {
	a := account{Name: entry.GetAttributeValue("uid"), UUID: entry.GetAttributeValue("entryUUID")}
	groups := l.base.Child("ou", "groups")
	for _, value := range entry.GetAttributeValues("memberOf") {
		if name, err := ldapserver.ParseDN(value); err == nil {
			if kind, group, ok := name.ChildOf(groups); ok && kind == "cn" {
				a.Groups = append(a.Groups, group)
			}
		}
	}
	return a
}

var accountAttributes = []string{"uid", "entryUUID", "memberOf"}

// lookUp reads the entry of a user
func (l *link) lookUp(username string) (account, error) {
	result, err := l.Search(ldap.NewSearchRequest(l.person(username).String(), ldap.ScopeBaseObject, ldap.NeverDerefAliases, 0, 0, false,
		"(objectClass=posixAccount)", accountAttributes, nil))
	if err != nil {
		if ldap.IsErrorWithCode(err, ldap.LDAPResultNoSuchObject) {
			return account{}, errRefused
		}
		return account{}, err
	}
	if len(result.Entries) != 1 {
		return account{}, errRefused
	}
	a := l.read(result.Entries[0])
	if a.UUID == "" {
		return account{}, errors.New("the directory server sent an incomplete account")
	}
	return a, nil
}

// everybody lists all accounts
func (l *link) everybody() ([]account, error) {
	result, err := l.SearchWithPaging(ldap.NewSearchRequest(l.base.Child("ou", "people").String(), ldap.ScopeSingleLevel, ldap.NeverDerefAliases, 0, 0, false,
		"(objectClass=posixAccount)", accountAttributes, nil), pageSize)
	if err != nil {
		return nil, err
	}
	list := []account{}
	for _, entry := range result.Entries {
		if a := l.read(entry); a.Name != "" && a.UUID != "" {
			list = append(list, a)
		}
	}
	if len(list) == 0 {
		//There is always the administrator who set it up. Without this
		//check an answer cut short would remove every account here.
		return nil, errors.New("the directory server sent an empty list of accounts")
	}
	return list, nil
}

// groupNames lists all groups
func (l *link) groupNames() ([]string, error) {
	result, err := l.SearchWithPaging(ldap.NewSearchRequest(l.base.Child("ou", "groups").String(), ldap.ScopeSingleLevel, ldap.NeverDerefAliases, 0, 0, false,
		"(objectClass=posixGroup)", []string{"cn"}, nil), pageSize)
	if err != nil {
		return nil, err
	}
	names := []string{}
	for _, entry := range result.Entries {
		names = append(names, entry.GetAttributeValue("cn"))
	}
	return names, nil
}

// changePassword changes the password of whoever is signed in
func (l *link) changePassword(oldPassword, newPassword string) error {
	_, err := l.PasswordModify(ldap.NewPasswordModifyRequest("", oldPassword, newPassword))
	if ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) {
		return errRefused
	}
	return err
}

// describe turns an error into one for the settings page
func describe(err error) *Problem {
	var p *Problem
	var refused *ldap.Error
	switch {
	case errors.As(err, &p):
		return p
	case errors.Is(err, errRemoved):
		return problem("removed", "The directory server does not know this server any more. Leave the directory and join again with a new code.")
	case errors.Is(err, errWrongServer):
		return problem("wrongserver", "Another server answered at this address, or the directory server was installed again")
	case errors.As(err, &refused) && refused.ResultCode < ldap.ErrorNetwork && refused.Err != nil:
		return problem("refused", "The directory server answered: {reason}", "reason", refused.Err.Error())
	}
	return problem("unreachable", "The directory server cannot be reached: {reason}", "reason", err.Error())
}

// forPeople is describe for somebody who is not an administrator: what is
// wrong with the connection, and the addresses in it, only go to the log
func forPeople(err error) *Problem {
	p := describe(err)
	if p.Key == "refused" {
		return p
	}
	logger.PrintAndLog(logTitle, "Could not change a password", p)
	return problem("away", "The directory server cannot be reached. Please try again later.")
}

// withdraw removes our own service account
func (l *link) withdraw(config *memberConfig) error {
	return l.Del(ldap.NewDelRequest(serviceName(l.base, config.Service).String(), nil))
}
