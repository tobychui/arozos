package actdir

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
	"imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	member.go

	The joined side. Somebody of the directory who signs in here for the
	first time gets an account here, which from then on is "managed": its
	groups follow the directory and it is removed when the directory removes
	it. Accounts made on this server stay as they are and always win over
	the directory, so nobody there can take over an account here.

	Accounts keep the hash of the last password that worked, to let people in
	while the directory server is away.
*/

const (
	kindRecord = "account/"

	stateManaged = "managed" //The directory decides about this account
	stateHeld    = "held"    //The name belonged to somebody whose files may still be here
	stateFree    = "free"    //An administrator gave the name to whoever has it in the directory

	goodLife    = time.Minute      //How long a password that worked is not asked again
	badLife     = 30 * time.Second //The same for one that did not
	downLife    = 15 * time.Second //How long to leave a server alone that did not answer
	syncEvery   = 10 * time.Minute
	maxBad      = 2000
	maxAskers   = 24 //Passwords being checked at the same time
	randomBytes = 32
)

// memberConfig is how this server is joined
type memberConfig struct {
	Domain       string    `json:"domain"`
	Addresses    []string  `json:"addresses"`
	Fingerprint  string    `json:"fingerprint"`
	Service      string    `json:"service"`
	Password     string    `json:"password"` //Sealed
	Joined       time.Time `json:"joined"`
	MemberChoice           //What the administrator picked
}

// MemberChoice is who of the directory gets which rights here
type MemberChoice struct {
	Groups       map[string]string `json:"groups"`       //Directory group to group here; "" for none, not listed for the same name
	DefaultGroup string            `json:"defaultGroup"` //For people without any other group, "" keeps them out
	AllowAdmins  bool              `json:"allowAdmins"`  //Let the directory give administrator rights here
}

type accountRecord struct {
	State string    `json:"state"`
	UUID  string    `json:"uuid"`
	Since time.Time `json:"since"`
}

type member struct {
	m    *Manager
	salt []byte //Passwords are only kept as a keyed hash of this process

	asking   singleflight.Group
	slots    chan struct{}
	applying sync.Mutex //Held while accounts change
	done     chan struct{}
	closing  sync.Once

	mu        sync.Mutex
	config    *memberConfig //nil while this server is on its own; never changed in place
	records   map[string]accountRecord
	good      map[string]remembered //By username
	bad       map[string]time.Time  //By keyed hash of name and password
	downUntil time.Time
	lastSync  time.Time
	lastError *Problem
	both      []string //Accounts here that also exist in the directory
	theirs    []string //Groups of the directory
}

type remembered struct {
	key   string
	until time.Time
}

func loadMember(m *Manager) (*member, error) {
	mb := &member{
		m:       m,
		salt:    make([]byte, randomBytes),
		slots:   make(chan struct{}, maxAskers),
		done:    make(chan struct{}),
		records: map[string]accountRecord{},
		good:    map[string]remembered{},
		bad:     map[string]time.Time{},
	}
	if _, err := rand.Read(mb.salt); err != nil {
		return nil, err
	}
	if m.opt.Database.KeyExists(table, keyMember) {
		config := memberConfig{}
		if err := m.opt.Database.Read(table, keyMember, &config); err != nil {
			return nil, err
		}
		mb.config = &config
	}
	err := readAll(m.opt.Database, kindRecord, func(name string, r accountRecord) { mb.records[name] = r })
	if err != nil {
		return nil, err
	}
	go mb.keepInStep()
	return mb, nil
}

func (mb *member) close() { mb.closing.Do(func() { close(mb.done) }) }

// keepInStep syncs now and then while this server is joined
func (mb *member) keepInStep() {
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-mb.done:
			return
		case <-timer.C:
		}
		if mb.joined() {
			if err := mb.sync(); err != nil {
				logger.PrintAndLog(logTitle, "Could not read the accounts of the directory", err)
			}
		}
		timer.Reset(syncEvery)
	}
}

func (mb *member) joined() bool { return mb.current() != nil }

func (mb *member) current() *memberConfig {
	mb.mu.Lock()
	defer mb.mu.Unlock()
	return mb.config
}

func (mb *member) record(username string) accountRecord {
	mb.mu.Lock()
	defer mb.mu.Unlock()
	return mb.records[username]
}

func (mb *member) setRecord(username string, r accountRecord) error {
	if r.Since.IsZero() {
		r.Since = now()
	}
	if err := mb.m.opt.Database.Write(table, kindRecord+username, r); err != nil {
		return err
	}
	mb.mu.Lock()
	mb.records[username] = r
	delete(mb.good, username)
	mb.mu.Unlock()
	return nil
}

func (mb *member) dropRecord(username string) {
	mb.m.opt.Database.Delete(table, kindRecord+username)
	mb.mu.Lock()
	delete(mb.records, username)
	delete(mb.good, username)
	mb.mu.Unlock()
}

// Managed reports whether the directory decides about an account of this
// server
func (m *Manager) Managed(username string) bool {
	return m.member.joined() && m.member.record(username).State == stateManaged && m.opt.Accounts.UserExists(username)
}

func (c *memberConfig) open(s *sealer) (*link, error) {
	password, err := s.open(c.Password)
	if err != nil {
		return nil, err
	}
	return openLink(c.Domain, c.Addresses, c.Fingerprint, c.Service, password)
}

// unreachable reports an error that says nothing about a password, as when
// the server is off or restarting
func unreachable(err error) bool {
	return err != nil && !errors.Is(err, errRefused) && !errors.Is(err, errRemoved)
}

// connect opens a link and keeps track of whether the server answers
func (mb *member) connect(config *memberConfig) (*link, error) {
	l, err := config.open(mb.m.sealer)
	mb.mu.Lock()
	defer mb.mu.Unlock()
	if mb.config != config {
		//Left or changed in the meantime
		return l, err
	}
	switch {
	case err == nil:
		mb.downUntil = time.Time{}
	case errors.Is(err, errRemoved):
		mb.lastError = describe(err)
	default:
		mb.downUntil = now().Add(downLife)
		mb.lastError = describe(err)
	}
	return l, err
}

const (
	reasonWrong   = "Invalid username or password"
	reasonAway    = "Invalid username or password. The directory server cannot be reached, so only people who signed in here before can sign in now."
	reasonRemoved = "This server no longer belongs to its directory. Please tell the administrator."
)

// SignIn decides about a name and password for every way to sign in to this
// server. Decided is false for accounts of this server itself.
func (m *Manager) SignIn(username, password string) (result auth.ForwardAuthResult) {
	mb := m.member
	config := mb.current()
	if config == nil || username == "" || password == "" {
		return result
	}
	exists := m.opt.Accounts.UserExists(username)
	if exists && mb.record(username).State != stateManaged {
		return result
	}
	//A name that could not have an account here is not worth asking about
	if auth.ValidateUsername(username) != nil {
		return result
	}
	accept := auth.ForwardAuthResult{Decided: true, Accepted: true}
	refuse := func(reason string) auth.ForwardAuthResult {
		return auth.ForwardAuthResult{Decided: true, Reason: reason}
	}

	key := mb.keyOf(username, password)
	mb.mu.Lock()
	t := now()
	good, known := mb.good[username]
	badUntil, wrong := mb.bad[key]
	down := t.Before(mb.downUntil)
	mb.mu.Unlock()
	switch {
	case exists && known && good.key == key && t.Before(good.until):
		return accept
	case wrong && t.Before(badUntil):
		return refuse(reasonWrong)
	case down:
		return mb.fromMemory(username, password)
	}

	_, err, _ := mb.asking.Do(key, func() (any, error) { return nil, mb.ask(config, username, password, key) })
	var p *Problem
	switch {
	case err == nil:
		return accept
	case errors.As(err, &p):
		return refuse(p.Error())
	case errors.Is(err, errRefused):
		return refuse(reasonWrong)
	case errors.Is(err, errRemoved):
		return refuse(reasonRemoved)
	}
	return mb.fromMemory(username, password)
}

func (mb *member) keyOf(username, password string) string {
	mac := hmac.New(sha256.New, mb.salt)
	mac.Write([]byte(username + "\x00" + password))
	return string(mac.Sum(nil))
}

// fromMemory compares with the last password that worked
func (mb *member) fromMemory(username, password string) auth.ForwardAuthResult {
	hash := mb.m.opt.Accounts.PasswordHash(username)
	if mb.record(username).State == stateManaged && sameHash(hash, auth.Hash(password)) {
		return auth.ForwardAuthResult{Decided: true, Accepted: true}
	}
	return auth.ForwardAuthResult{Decided: true, Reason: reasonAway}
}

// ask checks a password with the directory and brings the account up to date
func (mb *member) ask(config *memberConfig, username, password, key string) error {
	select {
	case mb.slots <- struct{}{}:
		defer func() { <-mb.slots }()
	case <-time.After(askTimeout):
		return errors.New("too many people are signing in at the same time")
	}
	l, err := mb.connect(config)
	if err != nil {
		return err
	}
	defer l.Close()
	if err := l.signIn(username, password); err != nil {
		if errors.Is(err, errRefused) {
			mb.rememberBad(key)
		}
		return err
	}
	person, err := l.lookUp(username)
	if err != nil {
		return err
	}
	if person.Name != username {
		//LDAP does not look at case. Two spellings here would be two
		//accounts of one person.
		mb.rememberBad(key)
		return errRefused
	}
	if err := mb.admit(config, person, auth.Hash(password)); err != nil {
		return err
	}
	mb.mu.Lock()
	mb.good[username] = remembered{key, now().Add(goodLife)}
	mb.mu.Unlock()
	return nil
}

func (mb *member) rememberBad(key string) {
	mb.mu.Lock()
	defer mb.mu.Unlock()
	if len(mb.bad) >= maxBad {
		mb.bad = map[string]time.Time{}
	}
	mb.bad[key] = now().Add(badLife)
}

// admit makes or updates the account of somebody whose password was right
func (mb *member) admit(config *memberConfig, person account, hash string) error {
	mb.applying.Lock()
	defer mb.applying.Unlock()
	if mb.current() != config {
		return errors.New("the directory was changed at the same moment")
	}
	accounts := mb.m.opt.Accounts
	record := mb.record(person.Name)
	exists := accounts.UserExists(person.Name)
	held := func(uuid string) error {
		if record.State != stateHeld {
			if err := mb.setRecord(person.Name, accountRecord{State: stateHeld, UUID: uuid}); err != nil {
				return err
			}
		}
		return problem("held", "Your password is right, but files of an earlier account called {name} are still on this server. Ask its administrator to release the name in System Settings > ArozAD.", "name", person.Name)
	}
	switch {
	case exists && record.State != stateManaged:
		//Made here while we were asking
		return errRefused
	case record.State == stateManaged && record.UUID != person.UUID:
		//Somebody new got the name before the next sync
		if exists {
			mb.remove(person.Name, record.UUID)
			record = mb.record(person.Name)
		}
		return held(record.UUID)
	case record.State == stateHeld && (record.UUID == "" || record.UUID != person.UUID):
		return held(record.UUID)
	case record.State == "" && accounts.HasFiles(person.Name):
		return held("")
	}
	if !exists {
		for _, name := range accounts.ListUsers() {
			if name != person.Name && strings.EqualFold(name, person.Name) {
				//Their folders would be one and the same on Windows and macOS
				return problem("case", "This server already has an account called {name}", "name", name)
			}
		}
	}
	groups := config.groupsFor(person.Groups, accounts.ListGroups())
	if len(groups) == 0 {
		if exists {
			mb.remove(person.Name, person.UUID)
		}
		return problem("nogroup", "Your password is right, but none of your groups may use this server")
	}
	if err := mb.setGroups(person.Name, groups); err != nil {
		return err
	}
	//The hash comes last: with it the account exists
	if accounts.PasswordHash(person.Name) != hash {
		if err := accounts.SetPasswordHash(person.Name, hash); err != nil {
			return err
		}
	}
	if record.State != stateManaged {
		logger.PrintAndLog(logTitle, person.Name+" of "+config.Domain+" signed in here for the first time", nil)
		return mb.setRecord(person.Name, accountRecord{State: stateManaged, UUID: person.UUID})
	}
	return nil
}

func (mb *member) setGroups(username string, groups []string) error {
	accounts := mb.m.opt.Accounts
	if strings.Join(accounts.Groups(username), "\n") == strings.Join(groups, "\n") {
		return nil
	}
	return accounts.SetGroups(username, groups)
}

// remove deletes a managed account and keeps its name for the same person
func (mb *member) remove(username, uuid string) {
	if err := mb.setRecord(username, accountRecord{State: stateHeld, UUID: uuid}); err != nil {
		logger.PrintAndLog(logTitle, "Could not write down that "+username+" is gone", err)
	}
	if err := mb.m.opt.Accounts.DeleteUser(username); err != nil {
		logger.PrintAndLog(logTitle, "Could not remove "+username, err)
	}
}

// accountRemoved is called for every account that is removed here, also by
// an administrator
func (mb *member) accountRemoved(username string) {
	if r := mb.record(username); r.State == stateManaged {
		mb.setRecord(username, accountRecord{State: stateHeld, UUID: r.UUID})
	}
}

// groupsFor maps the groups of the directory to groups of this server
func (c MemberChoice) groupsFor(theirs []string, ours []Group) []string {
	here := map[string]Group{}
	for _, g := range ours {
		here[g.Name] = g
	}
	allowed := func(name string) bool {
		g, ok := here[name]
		return ok && (c.AllowAdmins || !g.Admin)
	}
	out, seen := []string{}, map[string]bool{}
	for _, name := range theirs {
		target, listed := c.Groups[name]
		if !listed {
			target = name
		}
		if target != "" && allowed(target) && !seen[target] {
			seen[target] = true
			out = append(out, target)
		}
	}
	if len(out) == 0 && c.DefaultGroup != "" && allowed(c.DefaultGroup) {
		out = append(out, c.DefaultGroup)
	}
	return out
}

// sync brings the managed accounts in step with the directory
func (mb *member) sync() error {
	config := mb.current()
	if config == nil {
		return problem("notjoined", "This server is not joined to a directory")
	}
	people, theirs, err := mb.fetch(config)
	if err != nil {
		mb.mu.Lock()
		if mb.config == config {
			mb.lastError = describe(err)
		}
		mb.mu.Unlock()
		return err
	}

	mb.applying.Lock()
	defer mb.applying.Unlock()
	if mb.current() != config {
		return nil
	}
	accounts := mb.m.opt.Accounts
	groups := accounts.ListGroups()
	if len(groups) == 0 {
		return errors.New("the groups of this server cannot be read")
	}
	mb.mu.Lock()
	managed := map[string]accountRecord{}
	for name, r := range mb.records {
		if r.State == stateManaged {
			managed[name] = r
		}
	}
	mb.mu.Unlock()
	both := []string{}
	for _, name := range accounts.ListUsers() {
		if _, ok := managed[name]; !ok {
			if _, ok := people[name]; ok {
				both = append(both, name)
			}
		}
	}
	sort.Strings(both)
	for name, r := range managed {
		if !accounts.UserExists(name) {
			continue
		}
		person, ok := people[name]
		if !ok || person.UUID != r.UUID {
			logger.PrintAndLog(logTitle, name+" is no longer in the directory, removing the account here", nil)
			mb.remove(name, r.UUID)
			continue
		}
		mine := config.groupsFor(person.Groups, groups)
		if len(mine) == 0 {
			logger.PrintAndLog(logTitle, name+" has no group that may use this server, removing the account here", nil)
			mb.remove(name, r.UUID)
			continue
		}
		if err := mb.setGroups(name, mine); err != nil {
			logger.PrintAndLog(logTitle, "Could not update the groups of "+name, err)
		}
	}
	mb.mu.Lock()
	mb.lastSync, mb.lastError, mb.both, mb.theirs = now(), nil, both, theirs
	mb.mu.Unlock()
	return nil
}

func (mb *member) fetch(config *memberConfig) (map[string]account, []string, error) {
	l, err := mb.connect(config)
	if err != nil {
		return nil, nil, err
	}
	defer l.Close()
	list, err := l.everybody()
	if err != nil {
		return nil, nil, err
	}
	groups, err := l.groupNames()
	if err != nil {
		return nil, nil, err
	}
	sort.Strings(groups)
	people := map[string]account{}
	for _, a := range list {
		people[a.Name] = a
	}
	return people, groups, nil
}

// ChangePassword changes the password of a managed account in the directory.
// Handled is false for accounts of this server itself.
func (m *Manager) ChangePassword(username, oldPassword, newPassword string) (handled bool, err error) {
	if !m.Managed(username) {
		return false, nil
	}
	mb := m.member
	config := mb.current()
	if config == nil {
		return false, nil
	}
	if newPassword == "" || oldPassword == "" {
		return true, problem("emptypassword", "The password cannot be empty")
	}
	wrong := problem("oldpassword", "The current password is incorrect")
	l, err := mb.connect(config)
	if err != nil {
		return true, forPeople(err)
	}
	defer l.Close()
	if err := l.signIn(username, oldPassword); errors.Is(err, errRefused) {
		return true, wrong
	} else if err != nil {
		return true, forPeople(err)
	}
	if err := l.changePassword(oldPassword, newPassword); errors.Is(err, errRefused) {
		return true, wrong
	} else if err != nil {
		return true, forPeople(err)
	}
	mb.applying.Lock()
	defer mb.applying.Unlock()
	if m.Managed(username) {
		err = m.opt.Accounts.SetPasswordHash(username, auth.Hash(newPassword))
	}
	mb.mu.Lock()
	delete(mb.good, username)
	mb.bad = map[string]time.Time{}
	mb.mu.Unlock()
	return true, err
}

// Preview is what an administrator sees before joining
type Preview struct {
	Domain    string   `json:"domain"`
	Addresses []string `json:"addresses"`
	People    int      `json:"people"`
	Groups    []string `json:"groups"`
	Both      []string `json:"both"` //Accounts that exist here, too
}

func (m *Manager) mayJoin() error {
	if m.member.joined() {
		return problem("alreadyjoined", "This server is joined to a directory already")
	}
	if m.offering() {
		return problem("offering", "This server is a directory server itself. Turn that off before joining another one.")
	}
	if m.opt.ClusterOrigin != nil {
		if origin := m.opt.ClusterOrigin(); origin != "" {
			return problem("cluster", "The accounts of this server come from {name} in its cluster. Join the directory there instead.", "name", origin)
		}
	}
	return nil
}

// LookAt reads a join code and shows what joining would mean. The code can
// still be used afterwards.
func (m *Manager) LookAt(code string) (*Preview, error) {
	if err := m.mayJoin(); err != nil {
		return nil, err
	}
	c, err := parseJoinCode(code)
	if err != nil {
		return nil, err
	}
	l, err := openLink(c.Domain, c.Addresses, c.Fingerprint, c.Service, c.Password)
	if err != nil {
		if errors.Is(err, errRemoved) {
			return nil, problem("usedcode", "This join code was used already, or is too old. Make a new one on the directory server.")
		}
		return nil, describe(err)
	}
	defer l.Close()
	people, err := l.everybody()
	if err != nil {
		return nil, describe(err)
	}
	groups, err := l.groupNames()
	if err != nil {
		return nil, describe(err)
	}
	p := &Preview{Domain: c.Domain, Addresses: c.Addresses, People: len(people), Groups: groups, Both: []string{}}
	for _, a := range people {
		if m.opt.Accounts.UserExists(a.Name) {
			p.Both = append(p.Both, a.Name)
		}
	}
	sort.Strings(p.Both)
	sort.Strings(p.Groups)
	return p, nil
}

// check makes sure the choice fits the groups of this server
func (m *Manager) checkChoice(c MemberChoice) error {
	here := map[string]Group{}
	for _, g := range m.opt.Accounts.ListGroups() {
		here[g.Name] = g
	}
	targets := []string{c.DefaultGroup}
	for _, target := range c.Groups {
		targets = append(targets, target)
	}
	for _, target := range targets {
		if target == "" {
			continue
		}
		g, ok := here[target]
		if !ok {
			return problem("unknowngroup", "There is no group called {name} on this server", "name", target)
		}
		if g.Admin && !c.AllowAdmins {
			return problem("admingroup", "{name} has administrator rights here. Allow administrators of the directory first, or choose another group.", "name", target)
		}
	}
	return nil
}

// Join makes this server take accounts from the directory of a join code
func (m *Manager) Join(code string, choice MemberChoice) error {
	m.setting.Lock()
	defer m.setting.Unlock()
	if err := m.mayJoin(); err != nil {
		return err
	}
	if err := m.checkChoice(choice); err != nil {
		return err
	}
	c, err := parseJoinCode(code)
	if err != nil {
		return err
	}
	l, err := openLink(c.Domain, c.Addresses, c.Fingerprint, c.Service, c.Password)
	if err != nil {
		if errors.Is(err, errRemoved) {
			return problem("usedcode", "This join code was used already, or is too old. Make a new one on the directory server.")
		}
		return describe(err)
	}
	defer l.Close()

	password, err := newServicePassword()
	if err != nil {
		return err
	}
	sealed, err := m.sealer.seal(password)
	if err != nil {
		return err
	}
	config := &memberConfig{Domain: c.Domain, Addresses: c.Addresses, Fingerprint: c.Fingerprint, Service: c.Service, Password: sealed, Joined: now(), MemberChoice: choice}
	//Written down before the old password stops working
	if err := m.opt.Database.Write(table, keyMember, config); err != nil {
		return err
	}
	if err := l.changePassword(c.Password, password); err != nil {
		m.opt.Database.Delete(table, keyMember)
		return describe(err)
	}
	m.member.use(config)
	logger.PrintAndLog(logTitle, "Joined the directory "+c.Domain, nil)
	if err := m.member.sync(); err != nil {
		logger.PrintAndLog(logTitle, "The first sync failed", err)
	}
	return nil
}

func (mb *member) use(config *memberConfig) {
	mb.mu.Lock()
	defer mb.mu.Unlock()
	mb.config = config
	mb.good, mb.bad = map[string]remembered{}, map[string]time.Time{}
	mb.downUntil, mb.lastError = time.Time{}, nil
	if config == nil {
		mb.lastSync, mb.both, mb.theirs = time.Time{}, nil, nil
	}
}

// SetMember changes how the accounts of the directory are used, and where
// the directory server is
func (m *Manager) SetMember(choice MemberChoice, addresses []string) error {
	m.setting.Lock()
	defer m.setting.Unlock()
	config := m.member.current()
	if config == nil {
		return problem("notjoined", "This server is not joined to a directory")
	}
	if err := m.checkChoice(choice); err != nil {
		return err
	}
	changed := *config
	changed.MemberChoice = choice
	var err error
	if changed.Addresses, err = checkAddresses(addresses); err != nil {
		return err
	}
	if err := m.opt.Database.Write(table, keyMember, changed); err != nil {
		return err
	}
	m.member.use(&changed)
	if err := m.member.sync(); err != nil {
		return describe(err)
	}
	return nil
}

// Sync reads the accounts of the directory now
func (m *Manager) Sync() error {
	if err := m.member.sync(); err != nil {
		return describe(err)
	}
	return nil
}

// Leave ends the membership. The accounts of the directory either stay, as
// accounts of this server with the last password that worked, or go.
func (m *Manager) Leave(removeAccounts bool, caller string) error {
	m.setting.Lock()
	defer m.setting.Unlock()
	mb := m.member
	config := mb.current()
	if config == nil {
		return problem("notjoined", "This server is not joined to a directory")
	}
	if removeAccounts && m.Managed(caller) {
		return problem("leaveself", "This would remove the account you are signed in with. Sign in with an account of this server first, or keep the accounts.")
	}
	if err := m.opt.Database.Delete(table, keyMember); err != nil {
		return err
	}
	mb.use(nil)

	mb.applying.Lock()
	defer mb.applying.Unlock()
	mb.mu.Lock()
	records := mb.records
	mb.records = map[string]accountRecord{}
	mb.mu.Unlock()
	for name, r := range records {
		m.opt.Database.Delete(table, kindRecord+name)
		if removeAccounts && r.State == stateManaged && m.opt.Accounts.UserExists(name) {
			if err := m.opt.Accounts.DeleteUser(name); err != nil {
				logger.PrintAndLog(logTitle, "Could not remove "+name, err)
			}
		}
	}
	logger.PrintAndLog(logTitle, "Left the directory "+config.Domain, nil)

	//The directory server may be gone for good, which must not stop this
	if l, err := config.open(m.sealer); err == nil {
		defer l.Close()
		if err := l.withdraw(config); err != nil {
			logger.PrintAndLog(logTitle, "This server is still listed on the directory server", err)
		}
	}
	return nil
}

// Adopt hands an account of this server over to the person who has the same
// name in the directory. Its files and settings stay.
func (m *Manager) Adopt(username string) error {
	mb := m.member
	config := mb.current()
	if config == nil {
		return problem("notjoined", "This server is not joined to a directory")
	}
	if !m.opt.Accounts.UserExists(username) || m.Managed(username) {
		return problem("notlocal", "{name} is not an account of this server itself", "name", username)
	}
	if auth.ValidateUsername(username) != nil {
		return problem("oddname", "{name} is a name the directory cannot use", "name", username)
	}
	if len(m.administrators([]string{username})) > 0 {
		return problem("adoptadmin", "{name} is an administrator of this server. Administrators keep their own account here, so that somebody can always sign in.", "name", username)
	}
	l, err := mb.connect(config)
	if err != nil {
		return describe(err)
	}
	defer l.Close()
	person, err := l.lookUp(username)
	if errors.Is(err, errRefused) || err == nil && person.Name != username {
		return problem("notthere", "There is nobody called {name} in the directory", "name", username)
	} else if err != nil {
		return describe(err)
	}
	groups := config.groupsFor(person.Groups, m.opt.Accounts.ListGroups())
	if len(groups) == 0 {
		return problem("adoptgroup", "None of the groups of {name} may use this server", "name", username)
	}

	mb.applying.Lock()
	defer mb.applying.Unlock()
	if mb.current() != config {
		return problem("notjoined", "This server is not joined to a directory")
	}
	//The password used here so far must not work while the directory is away
	random, err := newServicePassword()
	if err != nil {
		return err
	}
	if err := m.opt.Accounts.SetPasswordHash(username, auth.Hash(random)); err != nil {
		return err
	}
	if err := mb.setGroups(username, groups); err != nil {
		return err
	}
	if err := mb.setRecord(username, accountRecord{State: stateManaged, UUID: person.UUID}); err != nil {
		return err
	}
	mb.mu.Lock()
	both := []string{}
	for _, name := range mb.both {
		if name != username {
			both = append(both, name)
		}
	}
	mb.both = both
	mb.mu.Unlock()
	return nil
}

// administrators returns those of the names that are administrators here
func (m *Manager) administrators(names []string) []string {
	admins := map[string]bool{}
	for _, g := range m.opt.Accounts.ListGroups() {
		admins[g.Name] = g.Admin
	}
	found := []string{}
	for _, name := range names {
		if slices.ContainsFunc(m.opt.Accounts.Groups(name), func(g string) bool { return admins[g] }) {
			found = append(found, name)
		}
	}
	return found
}

// Release gives a held name, and the files left under it, to whoever has the
// name in the directory now
func (m *Manager) Release(username string) error {
	mb := m.member
	mb.applying.Lock()
	defer mb.applying.Unlock()
	if mb.record(username).State != stateHeld {
		return problem("notheld", "{name} is not held back", "name", username)
	}
	return mb.setRecord(username, accountRecord{State: stateFree})
}

// MemberAccount is one line of the list of accounts
type MemberAccount struct {
	Name   string   `json:"name"`
	State  string   `json:"state"`
	Groups []string `json:"groups"`
	Since  int64    `json:"since"`
}

// MemberStatus is the state of the membership for the settings page
type MemberStatus struct {
	Domain    string          `json:"domain"`
	Addresses []string        `json:"addresses"`
	Service   string          `json:"service"` //What the directory server calls this one
	Joined    int64           `json:"joined"`
	LastSync  int64           `json:"lastSync"` //0 for never since the start
	Error     *Problem        `json:"-"`
	Accounts  []MemberAccount `json:"accounts"`
	Both      []string        `json:"both"`
	Admins    []string        `json:"admins"` //Those of Both that are administrators here
	Theirs    []string        `json:"theirs"` //Groups of the directory
	Origin    string          `json:"origin"` //Cluster member that decides the logins instead
	MemberChoice
}

// Member returns nil while this server is on its own
func (m *Manager) Member() *MemberStatus {
	mb := m.member
	mb.mu.Lock()
	config := mb.config
	if config == nil {
		mb.mu.Unlock()
		return nil
	}
	s := &MemberStatus{Domain: config.Domain, Addresses: config.Addresses, Service: config.Service, Joined: config.Joined.Unix(),
		Error: mb.lastError, Accounts: []MemberAccount{}, Both: append([]string{}, mb.both...), Theirs: append([]string{}, mb.theirs...), MemberChoice: config.MemberChoice}
	if len(s.Theirs) == 0 {
		//Not asked yet since the start: at least those with a choice
		for name := range config.Groups {
			s.Theirs = append(s.Theirs, name)
		}
		sort.Strings(s.Theirs)
	}
	if !mb.lastSync.IsZero() {
		s.LastSync = mb.lastSync.Unix()
	}
	for name, r := range mb.records {
		if r.State != stateFree {
			s.Accounts = append(s.Accounts, MemberAccount{Name: name, State: r.State, Since: r.Since.Unix()})
		}
	}
	mb.mu.Unlock()
	for i := range s.Accounts {
		if s.Accounts[i].Groups = m.opt.Accounts.Groups(s.Accounts[i].Name); s.Accounts[i].Groups == nil {
			s.Accounts[i].Groups = []string{}
		}
	}
	sort.Slice(s.Accounts, func(i, j int) bool { return s.Accounts[i].Name < s.Accounts[j].Name })
	s.Admins = m.administrators(s.Both)
	if m.opt.ClusterOrigin != nil {
		s.Origin = m.opt.ClusterOrigin()
	}
	return s
}
