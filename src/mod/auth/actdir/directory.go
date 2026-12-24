package actdir

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/auth/actdir/ldapserver"
)

/*
	directory.go

	The accounts of this server as a directory:

		dc=home,dc=example
		  ou=people    uid=alice    inetOrgPerson, posixAccount
		  ou=groups    cn=family    groupOfNames, posixGroup
		  ou=services  cn=...       service accounts, only seen by themselves

	Service accounts and administrators read all of it. Everybody else reads
	their own entry and the groups they are in, without the other members.
	No answer ever holds a password or its hash.
*/

// snapshotLife is how old the list of accounts may be. Passwords are never
// checked against it.
const snapshotLife = 2 * time.Second

var errWrongPassword = ldapserver.Errorf(ldapserver.CodeInvalidCredentials, "wrong name or password")

// identity is who signed in to the directory server
type identity struct {
	name     string
	username string //A user, or
	service  string //the key of a service account
	kind     string //of the service account

	//trusted is a user a joined server signs in. It slows down guessing
	//itself, by the address of whoever guesses; here they all look the same.
	trusted bool

	//changing is set while the owner changes their password on this very
	//connection, which then stays open
	changing atomic.Bool
}

func (i *identity) AuthzID() string { return "dn:" + i.name }

type person struct {
	name   string
	mail   string
	id     idRecord
	groups []*groupInfo
}

type groupInfo struct {
	name    string
	admin   bool
	id      idRecord
	members []*person
}

type snapshot struct {
	taken   time.Time
	people  map[string]*person //By folded name
	entries []*ldapserver.Entry
	tree    *ldapserver.Tree
	hidden  []string
}

type directory struct {
	m        *Manager
	base     ldapserver.DN
	people   ldapserver.DN
	groups   ldapserver.DN
	services ldapserver.DN
	throttle *throttle

	mu   sync.Mutex
	last *snapshot
}

func newDirectory(m *Manager, base ldapserver.DN) *directory {
	return &directory{
		m:        m,
		base:     base,
		people:   base.Child("ou", "people"),
		groups:   base.Child("ou", "groups"),
		services: base.Child("ou", "services"),
		throttle: newThrottle(),
	}
}

func serviceName(base ldapserver.DN, name string) ldapserver.DN {
	return base.Child("ou", "services").Child("cn", name)
}

func (d *directory) refresh() {
	d.mu.Lock()
	d.last = nil
	d.mu.Unlock()
}

func (d *directory) snapshot() (*snapshot, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.last != nil {
		if age := now().Sub(d.last.taken); age >= 0 && age < snapshotLife {
			return d.last, nil
		}
	}
	s, err := d.read()
	if err != nil {
		return nil, err
	}
	d.last = s
	return s, nil
}

// published picks the names that can be told apart without looking at case,
// which LDAP does not do. Of Bob and bob the one published first stays.
func (d *directory) published(kind string, names []string) (chosen, hidden []string) {
	names = append([]string{}, names...)
	sort.Slice(names, func(i, j int) bool {
		a, b := d.m.ids.known(kind, names[i]), d.m.ids.known(kind, names[j])
		if a != b {
			return a
		}
		return names[i] < names[j]
	})
	seen := map[string]bool{}
	for _, name := range names {
		key := ldapserver.Fold(name)
		if key == "" || seen[key] {
			hidden = append(hidden, name)
			continue
		}
		seen[key] = true
		chosen = append(chosen, name)
	}
	return chosen, hidden
}

// read builds the directory from the accounts
func (d *directory) read() (*snapshot, error) {
	accounts, ids := d.m.opt.Accounts, d.m.ids
	s := &snapshot{taken: now(), people: map[string]*person{}}

	infos := map[string]*groupInfo{}
	groupNames := []string{}
	for _, g := range accounts.ListGroups() {
		infos[g.Name] = &groupInfo{name: g.Name, admin: g.Admin}
		groupNames = append(groupNames, g.Name)
	}
	ids.keepOnly(kindGroup, groupNames)
	chosenGroups, hiddenGroups := d.published(kindGroup, groupNames)
	groups := map[string]*groupInfo{}
	for _, name := range chosenGroups {
		id, err := ids.of(kindGroup, name)
		if err != nil {
			return nil, err
		}
		infos[name].id = id
		groups[name] = infos[name]
	}

	users := []string{}
	for _, name := range accounts.ListUsers() {
		if accounts.UserExists(name) {
			users = append(users, name)
		}
	}
	ids.keepOnly(kindUser, users)
	chosen, hidden := d.published(kindUser, users)
	s.hidden = append(hidden, hiddenGroups...)
	people := make([]*person, 0, len(chosen))
	for _, name := range chosen {
		id, err := ids.of(kindUser, name)
		if err != nil {
			return nil, err
		}
		p := &person{name: name, mail: accounts.Email(name), id: id}
		for _, group := range accounts.Groups(name) {
			if g := groups[group]; g != nil {
				p.groups = append(p.groups, g)
				g.members = append(g.members, p)
			}
		}
		people = append(people, p)
		s.people[ldapserver.Fold(name)] = p
	}

	s.entries = d.branches()
	for _, p := range people {
		s.entries = append(s.entries, d.personEntry(p))
	}
	for _, name := range chosenGroups {
		s.entries = append(s.entries, d.groupEntry(groups[name], groups[name].members))
	}
	s.tree = ldapserver.NewTree(s.entries)
	return s, nil
}

func (d *directory) branches() []*ldapserver.Entry {
	branch := func(name ldapserver.DN, ou string) *ldapserver.Entry {
		return &ldapserver.Entry{Name: name, Attributes: []ldapserver.Attribute{
			{Name: "objectClass", Values: []string{"top", "organizationalUnit"}},
			{Name: "ou", Values: []string{ou}},
		}}
	}
	return []*ldapserver.Entry{
		{Name: d.base, Attributes: []ldapserver.Attribute{
			{Name: "objectClass", Values: []string{"top", "dcObject", "organization"}},
			{Name: "dc", Values: []string{d.base[0][0].Value}},
			{Name: "o", Values: []string{ProductName}},
		}},
		branch(d.people, "people"),
		branch(d.groups, "groups"),
		branch(d.services, "services"),
	}
}

func (d *directory) personEntry(p *person) *ldapserver.Entry {
	name := d.people.Child("uid", p.name)
	number := strconv.FormatInt(p.id.Number, 10)
	home := "/home/" + p.name //arozos-lint-ignore: a folder on the client, not here
	if auth.ValidateUsername(p.name) != nil {
		//An old account whose name is no safe folder name on another machine
		home = "/home/u" + number //arozos-lint-ignore: a folder on the client, not here
	}
	primary := number
	memberOf := []string{}
	for i, g := range p.groups {
		if i == 0 {
			primary = strconv.FormatInt(g.id.Number, 10)
		}
		memberOf = append(memberOf, d.groups.Child("cn", g.name).String())
	}
	attributes := []ldapserver.Attribute{
		{Name: "objectClass", Values: []string{"top", "person", "organizationalPerson", "inetOrgPerson", "posixAccount"}},
		{Name: "uid", Values: []string{p.name}},
		{Name: "cn", Values: []string{p.name}},
		{Name: "sn", Values: []string{p.name}},
		{Name: "displayName", Values: []string{p.name}},
		{Name: "sAMAccountName", Values: []string{p.name}},
		{Name: "uidNumber", Values: []string{number}},
		{Name: "gidNumber", Values: []string{primary}},
		{Name: "homeDirectory", Values: []string{home}},
		{Name: "loginShell", Values: []string{"/bin/sh"}}, //arozos-lint-ignore: for the client, not run here
		{Name: "entryUUID", Values: []string{p.id.UUID}, Operational: true},
		{Name: "entryDN", Values: []string{name.String()}, Operational: true},
	}
	if p.mail != "" {
		attributes = append(attributes, ldapserver.Attribute{Name: "mail", Values: []string{p.mail}})
	}
	if len(memberOf) > 0 {
		attributes = append(attributes, ldapserver.Attribute{Name: "memberOf", Values: memberOf})
	}
	return &ldapserver.Entry{Name: name, Attributes: attributes}
}

func (d *directory) groupEntry(g *groupInfo, members []*person) *ldapserver.Entry {
	name := d.groups.Child("cn", g.name)
	attributes := []ldapserver.Attribute{
		{Name: "objectClass", Values: []string{"top", "groupOfNames", "posixGroup"}},
		{Name: "cn", Values: []string{g.name}},
		{Name: "gidNumber", Values: []string{strconv.FormatInt(g.id.Number, 10)}},
		{Name: "entryUUID", Values: []string{g.id.UUID}, Operational: true},
		{Name: "entryDN", Values: []string{name.String()}, Operational: true},
	}
	if len(members) > 0 {
		names, uids := []string{}, []string{}
		for _, p := range members {
			names = append(names, d.people.Child("uid", p.name).String())
			uids = append(uids, p.name)
		}
		attributes = append(attributes,
			ldapserver.Attribute{Name: "member", Values: names},
			ldapserver.Attribute{Name: "memberUid", Values: uids})
	}
	return &ldapserver.Entry{Name: name, Attributes: attributes}
}

// Tree is what somebody may read
func (d *directory) Tree(who ldapserver.Identity) (*ldapserver.Tree, error) {
	i, ok := who.(*identity)
	if !ok || i == nil {
		return nil, nil
	}
	closed := ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "this account no longer exists")
	s, err := d.snapshot()
	if err != nil {
		return nil, err
	}
	if i.service != "" {
		if !d.m.hasService(i.service) {
			return nil, closed
		}
		//Some apps look up their own account first
		name, err := ldapserver.ParseDN(i.name)
		if err != nil {
			return nil, err
		}
		own := &ldapserver.Entry{Name: name, Attributes: []ldapserver.Attribute{
			{Name: "objectClass", Values: []string{"top", "applicationProcess"}},
			{Name: "cn", Values: []string{name[0][0].Value}},
		}}
		return s.tree.With(own), nil
	}

	p := s.people[ldapserver.Fold(i.username)]
	if p == nil || p.name != i.username || !d.m.opt.Accounts.UserExists(i.username) {
		return nil, closed
	}
	for _, g := range p.groups {
		if g.admin {
			return s.tree, nil
		}
	}
	entries := append(d.branches(), d.personEntry(p))
	for _, g := range p.groups {
		entries = append(entries, d.groupEntry(g, []*person{p}))
	}
	return ldapserver.NewTree(entries), nil
}

// tooMany is the answer to somebody who guessed wrong too often
func tooMany(wait time.Duration) error {
	return ldapserver.Errorf(ldapserver.CodeBusy, "too many wrong passwords, try again in %d seconds", int(math.Ceil(wait.Seconds())))
}

// Bind checks a name and password
func (d *directory) Bind(client ldapserver.Client, name ldapserver.DN, password string) (ldapserver.Identity, error) {
	key := name.Key() + "\n" + client.IP
	before, _ := client.Session.(*identity)
	trusted := before != nil && before.kind == KindServer && d.m.hasService(before.service)
	if wait := d.throttle.wait(key); wait > 0 && !trusted {
		return nil, tooMany(wait)
	}
	who, err := d.signIn(client, name, password)
	if err != nil {
		return nil, err
	}
	if who == nil {
		if !trusted {
			d.throttle.failed(key)
		}
		d.log(name[0][0].Value, client.IP, false)
		return nil, errWrongPassword
	}
	who.trusted = trusted
	d.throttle.worked(key)
	if who.username != "" {
		//Apps sign in all the time, that would only fill the log
		d.log(who.username, client.IP, true)
	}
	return who, nil
}

func (d *directory) log(name, ip string, ok bool) {
	if d.m.opt.LogSignIn != nil {
		d.m.opt.LogSignIn(name, ip, ok)
	}
}

// signIn returns nil when the name or password is wrong
func (d *directory) signIn(client ldapserver.Client, name ldapserver.DN, password string) (*identity, error) {
	if d.m.opt.AllowIP != nil && !d.m.opt.AllowIP(client.IP) {
		return nil, ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "this address may not sign in")
	}
	if kind, value, ok := name.ChildOf(d.services); ok && kind == "cn" {
		key, serviceKind, ok := d.m.signInService(value, password, client.IP)
		if !ok {
			return nil, nil
		}
		return &identity{name: serviceName(d.base, value).String(), service: key, kind: serviceKind}, nil
	}
	kind, value, ok := name.ChildOf(d.people)
	if !ok || kind != "uid" {
		return nil, nil
	}
	s, err := d.snapshot()
	if err != nil {
		return nil, err
	}
	p := s.people[ldapserver.Fold(value)]
	if p == nil && d.m.opt.Accounts.UserExists(value) {
		//Made a moment ago
		d.refresh()
		if s, err = d.snapshot(); err != nil {
			return nil, err
		}
		p = s.people[ldapserver.Fold(value)]
	}
	if p == nil || !d.m.opt.Accounts.CheckPassword(p.name, password) {
		return nil, nil
	}
	return &identity{name: d.people.Child("uid", p.name).String(), username: p.name}, nil
}

// ChangePassword lets people change their own password, and joined servers
// the one of their service account
func (d *directory) ChangePassword(client ldapserver.Client, who ldapserver.Identity, target ldapserver.DN, oldPassword, newPassword string) error {
	i, ok := who.(*identity)
	if !ok || i == nil {
		return ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "sign in first")
	}
	own, err := ldapserver.ParseDN(i.name)
	if err != nil {
		return err
	}
	if target != nil && target.Key() != own.Key() {
		return ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "only your own password can be changed")
	}
	if i.service != "" {
		return d.m.changeServicePassword(i.service, oldPassword, newPassword)
	}

	key := own.Key() + "\n" + client.IP
	if wait := d.throttle.wait(key); wait > 0 && !i.trusted {
		return tooMany(wait)
	}
	if !d.m.opt.Accounts.CheckPassword(i.username, oldPassword) {
		if !i.trusted {
			d.throttle.failed(key)
		}
		return ldapserver.Errorf(ldapserver.CodeInvalidCredentials, "the old password is wrong")
	}
	i.changing.Store(true)
	defer i.changing.Store(false)
	if err := d.m.opt.Accounts.ChangePassword(i.username, newPassword); err != nil {
		return ldapserver.Errorf(ldapserver.CodeUnwillingToPerform, "%s", err.Error())
	}
	return nil
}

// Delete lets a joined server take itself out when it leaves
func (d *directory) Delete(client ldapserver.Client, who ldapserver.Identity, name ldapserver.DN) error {
	i, ok := who.(*identity)
	if !ok || i == nil || i.kind != KindServer {
		return ldapserver.Errorf(ldapserver.CodeUnwillingToPerform, "this directory is read only")
	}
	own, err := ldapserver.ParseDN(i.name)
	if err != nil {
		return err
	}
	if name.Key() != own.Key() {
		return ldapserver.Errorf(ldapserver.CodeInsufficientAccess, "this directory is read only")
	}
	d.m.mu.Lock()
	defer d.m.mu.Unlock()
	if err := d.m.opt.Database.Delete(table, keyService+i.service); err != nil {
		return err
	}
	delete(d.m.services, i.service)
	return nil
}

// Contents describes the directory for the settings page
type Contents struct {
	BaseDN     string   `json:"baseDN"`
	PeopleDN   string   `json:"peopleDN"`
	GroupsDN   string   `json:"groupsDN"`
	ServicesDN string   `json:"servicesDN"`
	People     int      `json:"people"`
	Groups     int      `json:"groups"`
	Hidden     []string `json:"hidden"` //Names that differ from another one only in case
}

// Contents returns nil while the directory server is off
func (m *Manager) Contents() (*Contents, error) {
	m.mu.Lock()
	d := m.directory
	m.mu.Unlock()
	if d == nil {
		return nil, nil
	}
	s, err := d.snapshot()
	if err != nil {
		return nil, err
	}
	c := &Contents{BaseDN: d.base.String(), PeopleDN: d.people.String(), GroupsDN: d.groups.String(), ServicesDN: d.services.String(), People: len(s.people), Hidden: append([]string{}, s.hidden...)}
	c.Groups = len(s.entries) - len(s.people) - 4
	sort.Strings(c.Hidden)
	return c, nil
}

// joinNames writes a list for a message
func joinNames(names []string) string { return strings.Join(names, ", ") }
