package ldap

import (
	"fmt"
	"strings"

	"github.com/go-ldap/ldap/v3"
	auth "imuslab.com/arozos/mod/auth"
	"imuslab.com/arozos/mod/auth/ldap/ldapreader"
	"imuslab.com/arozos/mod/auth/oauth2/syncdb"
	reg "imuslab.com/arozos/mod/auth/register"
	db "imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/info/logger"
	permission "imuslab.com/arozos/mod/permission"
	"imuslab.com/arozos/mod/time/nightly"
	"imuslab.com/arozos/mod/user"
)

type ldapHandler struct {
	ag                *auth.AuthAgent
	ldapreader        *ldapreader.LdapReader
	reg               *reg.RegisterHandler
	coredb            *db.Database
	permissionHandler *permission.PermissionHandler
	userHandler       *user.UserHandler
	iconSystem        string
	syncdb            *syncdb.SyncDB
	nightlyManager    *nightly.TaskManager
}

type Config struct {
	Enabled      bool   `json:"enabled"`
	BindUsername string `json:"bind_username"`
	BindPassword string `json:"bind_password"` //Never filled in when read, see HasPassword
	HasPassword  bool   `json:"has_password"`
	FQDN         string `json:"fqdn"`
	BaseDN       string `json:"base_dn"`
	Security     string `json:"security"`
	SkipVerify   bool   `json:"skip_verify"`
}

type UserAccount struct {
	Username   string   `json:"username"`
	Group      []string `json:"group"`
	EquivGroup []string `json:"equiv_group"`
}

// syncorizeUserReturnInterface not designed to be used outside
type syncorizeUserReturnInterface struct {
	Userinfo    []UserAccount `json:"userinfo"`
	TotalLength int           `json:"total_length"`
	Length      int           `json:"length"`
	Error       string        `json:"error"`
}

// NewLdapHandler xxx
func NewLdapHandler(authAgent *auth.AuthAgent, register *reg.RegisterHandler, coreDb *db.Database, permissionHandler *permission.PermissionHandler, userHandler *user.UserHandler, nightlyManager *nightly.TaskManager, iconSystem string) *ldapHandler {
	//ldap handler init
	logger.PrintAndLog("Ldap", "Starting LDAP client...", nil)
	err := coreDb.NewTable("ldap")
	if err != nil {
		logger.PrintAndLog("Ldap", "Failed to create LDAP database. Terminating.", nil)
		panic(err)
	}

	LDAPHandler := ldapHandler{
		ag:                authAgent,
		ldapreader:        newReader(coreDb),
		reg:               register,
		coredb:            coreDb,
		permissionHandler: permissionHandler,
		userHandler:       userHandler,
		iconSystem:        iconSystem,
		syncdb:            syncdb.NewSyncDB(),
		nightlyManager:    nightlyManager,
	}

	nightlyManager.RegisterNightlyTask(LDAPHandler.NightlySync)

	return &LDAPHandler
}

// newReader connects with the saved settings
func newReader(coreDb *db.Database) *ldapreader.LdapReader {
	return ldapreader.NewLDAPReaderWithOptions(
		readSingleConfig("BindUsername", coreDb),
		readSingleConfig("BindPassword", coreDb),
		readSingleConfig("FQDN", coreDb),
		readSingleConfig("BaseDN", coreDb),
		ldapreader.Options{
			Security:   readSingleConfig("Security", coreDb),
			SkipVerify: readSingleConfig("SkipVerify", coreDb) == "true",
		},
	)
}

// isEnabled reports whether an administrator turned LDAP on. A server where it
// was never set up has no value, which counts as off.
func (ldap *ldapHandler) isEnabled() bool {
	return ldap.readSingleConfig("enabled") == "true"
}

// @para limit: -1 means unlimited
func (ldap *ldapHandler) getAllUser(limit int) ([]UserAccount, int, error) {
	//read the user account from ldap, if limit is -1 then it will read all USERS
	var accounts []UserAccount
	result, err := ldap.ldapreader.GetAllUser()
	if err != nil {
		return []UserAccount{}, 0, err
	}
	//loop through the result
	total := 0
	for _, v := range result {
		if ldapreader.Username(v) == "" {
			//Not somebody who can sign in
			continue
		}
		total++
		if limit == -1 || len(accounts) < limit {
			accounts = append(accounts, ldap.convertGroup(v))
		}
	}
	return accounts, total, nil
}

// groupNames returns the names of the groups in the memberOf values of an entry
func groupNames(ldapUser *ldap.Entry) []string {
	names := []string{}
	for _, value := range ldapUser.GetEqualFoldAttributeValues("memberOf") {
		dn, err := ldap.ParseDN(value)
		if err != nil || len(dn.RDNs) == 0 {
			continue
		}
		for _, attribute := range dn.RDNs[0].Attributes {
			if strings.EqualFold(attribute.Type, "cn") {
				names = append(names, attribute.Value)
			}
		}
	}
	return names
}

func (ldap *ldapHandler) convertGroup(ldapUser *ldap.Entry) UserAccount {
	//check the group belongs
	var Group []string
	var EquivGroup []string
	for _, name := range groupNames(ldapUser) {
		//check if the LDAP group is already exists in ArOZOS system
		if ldap.permissionHandler.GroupExists(name) {
			EquivGroup = append(EquivGroup, name)
		}
		//LDAP list
		Group = append(Group, name)
	}
	if len(EquivGroup) < 1 {
		if !ldap.permissionHandler.GroupExists(ldap.reg.GetDefaultUserGroup()) {
			//create new user group named default, prventing user don't have a group
			ldap.permissionHandler.NewPermissionGroup("default", false, 15<<30, []string{}, "Desktop")
			ldap.reg.SetDefaultUserGroup("default")
		}
		EquivGroup = append(EquivGroup, ldap.reg.GetDefaultUserGroup())
	}
	account := UserAccount{
		Username:   ldapreader.Username(ldapUser),
		Group:      Group,
		EquivGroup: EquivGroup,
	}
	return account
}

func (ldap *ldapHandler) NightlySync() {
	if ldap.isEnabled() {
		err := ldap.SynchronizeUserFromLDAP()
		if err != nil {
			logger.PrintAndLog("Ldap", fmt.Sprint(err), nil)
		}
	}
}

func (ldap *ldapHandler) SynchronizeUserFromLDAP() error {
	//check if suer is admin before executing the command
	//if user is admin then check if user will lost him/her's admin access
	ldapUsersList, _, err := ldap.getAllUser(-1)
	if err != nil {
		return err
	}
	for _, ldapUser := range ldapUsersList {
		//Only accounts made from LDAP follow its groups: an account of the
		//same name made any other way keeps its own
		if ldap.ag.UserExists(ldapUser.Username) && ldap.ag.IsLDAPAccount(ldapUser.Username) {
			//if exists, then check if the user group is the same with ldap's setting
			//Get the permission groups by their ids
			userinfo, err := ldap.userHandler.GetUserInfoFromUsername(ldapUser.Username)
			if err != nil {
				return err
			}
			newPermissionGroups := ldap.permissionHandler.GetPermissionGroupByNameList(ldapUser.EquivGroup)
			//Set the user's permission to these groups
			userinfo.SetUserPermissionGroup(newPermissionGroups)
		}
	}
	return nil
}
