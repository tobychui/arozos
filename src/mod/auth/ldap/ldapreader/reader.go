package ldapreader

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"
)

/*
	reader.go

	Reads users from another LDAP server and checks their passwords. A
	password is right only when the server accepts the bind made with it;
	what a search returns says nothing, because many servers let anybody
	read.
*/

// How the connection to the server is protected
const (
	SecurityNone     = "none"     //Passwords cross the network in clear text
	SecurityStartTLS = "starttls" //Switches to TLS on the normal port
	SecurityLDAPS    = "ldaps"    //TLS from the start
)

const connectTimeout = 10 * time.Second

// ErrBindRefused means the server refused the account ArozOS reads with
var ErrBindRefused = errors.New("the LDAP server refused the bind account")

// Options is how to connect to the server
type Options struct {
	Security   string //SecurityNone when empty
	SkipVerify bool   //Accept any certificate
}

type LdapReader struct {
	username string
	password string
	server   string
	basedn   string
	options  Options
}

// ValidSecurity reports whether a security setting is known
func ValidSecurity(security string) bool {
	return security == SecurityNone || security == SecurityStartTLS || security == SecurityLDAPS
}

// NewLDAPReader reads from server, a host name or address with an optional
// port, over an unprotected connection
func NewLDAPReader(username string, password string, server string, basedn string) *LdapReader {
	return NewLDAPReaderWithOptions(username, password, server, basedn, Options{})
}

// NewLDAPReaderWithOptions is NewLDAPReader with a protected connection
func NewLDAPReaderWithOptions(username string, password string, server string, basedn string, options Options) *LdapReader {
	if !ValidSecurity(options.Security) {
		options.Security = SecurityNone
	}
	return &LdapReader{
		username: username,
		password: password,
		server:   server,
		basedn:   basedn,
		options:  options,
	}
}

// userDN is the entry of a user. The name is escaped, so it cannot point
// anywhere else in the directory.
func (handler *LdapReader) userDN(username string) string {
	return "uid=" + ldap.EscapeDN(username) + "," + handler.basedn
}

func (handler *LdapReader) GetUser(username string) (*ldap.Entry, error) {
	conn, err := handler.connectAsReader()
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	entries, err := search(conn, handler.userDN(username), ldap.ScopeWholeSubtree)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, fmt.Errorf("nothing found for user %s", username)
	}
	return entries[0], nil
}

func (handler *LdapReader) GetAllUser() ([]*ldap.Entry, error) {
	conn, err := handler.connectAsReader()
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	return search(conn, handler.basedn, ldap.ScopeWholeSubtree)
}

// Authenticate checks a user's password. An error means the server could not
// answer; a wrong name or password is (false, nil).
func (handler *LdapReader) Authenticate(username string, password string) (bool, error) {
	if username == "" || password == "" {
		//An empty password asks for an anonymous session, which succeeds
		return false, nil
	}
	conn, err := handler.connect()
	if err != nil {
		return false, err
	}
	defer conn.Close()

	dn := handler.userDN(username)
	if err := conn.Bind(dn, password); err != nil {
		if ldap.IsErrorAnyOf(err, ldap.LDAPResultInvalidCredentials, ldap.LDAPResultNoSuchObject,
			ldap.LDAPResultUnwillingToPerform, ldap.LDAPResultInvalidDNSyntax, ldap.LDAPResultInappropriateAuthentication) {
			return false, nil
		}
		return false, err
	}

	//LDAP ignores the case of a name and ArozOS does not, so the entry has to
	//carry the name as it was typed
	entries, err := search(conn, dn, ldap.ScopeBaseObject)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if Username(entry) == username {
			return true, nil
		}
	}
	return false, nil
}

// Username is the name a directory entry signs in with
func Username(entry *ldap.Entry) string {
	if uid := entry.GetEqualFoldAttributeValue("uid"); uid != "" {
		return uid
	}
	return entry.GetEqualFoldAttributeValue("cn")
}

func (handler *LdapReader) connectAsReader() (*ldap.Conn, error) {
	conn, err := handler.connect()
	if err != nil {
		return nil, err
	}
	if err := conn.Bind(handler.username, handler.password); err != nil {
		conn.Close()
		if ldap.IsErrorWithCode(err, ldap.LDAPResultInvalidCredentials) || ldap.IsErrorWithCode(err, ldap.ErrorEmptyPassword) {
			return nil, ErrBindRefused
		}
		return nil, err
	}
	return conn, nil
}

// address splits the configured server into the host and the address to dial
func (handler *LdapReader) address() (host string, addr string, err error) {
	server := strings.TrimSpace(handler.server)
	if server == "" {
		return "", "", errors.New("no LDAP server is set")
	}
	if h, p, splitErr := net.SplitHostPort(server); splitErr == nil && h != "" && p != "" {
		return h, server, nil
	}
	host = strings.Trim(server, "[]")
	port := "389"
	if handler.options.Security == SecurityLDAPS {
		port = "636"
	}
	return host, net.JoinHostPort(host, port), nil
}

func (handler *LdapReader) connect() (*ldap.Conn, error) {
	host, addr, err := handler.address()
	if err != nil {
		return nil, err
	}
	tlsConfig := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12, InsecureSkipVerify: handler.options.SkipVerify}
	target := url.URL{Scheme: "ldap", Host: addr}
	if handler.options.Security == SecurityLDAPS {
		target.Scheme = "ldaps"
	}
	conn, err := ldap.DialURL(target.String(), ldap.DialWithTLSDialer(tlsConfig, &net.Dialer{Timeout: connectTimeout}))
	if err != nil {
		return nil, err
	}
	conn.SetTimeout(connectTimeout)
	if handler.options.Security == SecurityStartTLS {
		if err := conn.StartTLS(tlsConfig); err != nil {
			conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

func search(conn *ldap.Conn, dn string, scope int) ([]*ldap.Entry, error) {
	result, err := conn.Search(ldap.NewSearchRequest(
		dn,
		scope,
		ldap.NeverDerefAliases,
		0,
		0,
		false,
		"(objectClass=person)",
		[]string{"uid", "memberOf", "cn", "sAMAccountName"},
		nil,
	))
	if err != nil {
		return nil, fmt.Errorf("search error: %w", err)
	}
	if len(result.Entries) == 0 {
		return nil, errors.New("couldn't fetch search entries")
	}
	return result.Entries, nil
}
