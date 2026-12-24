package ldap

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"imuslab.com/arozos/mod/auth/ldap/ldapreader"
	"imuslab.com/arozos/mod/utils"
)

func (ldap *ldapHandler) ReadConfig(w http.ResponseWriter, r *http.Request) {
	security := ldap.readSingleConfig("Security")
	if !ldapreader.ValidSecurity(security) {
		security = ldapreader.SecurityNone
	}
	//The bind password stays on the server, the page only learns there is one
	config, err := json.Marshal(Config{
		Enabled:      ldap.isEnabled(),
		BindUsername: ldap.readSingleConfig("BindUsername"),
		HasPassword:  ldap.readSingleConfig("BindPassword") != "",
		FQDN:         ldap.readSingleConfig("FQDN"),
		BaseDN:       ldap.readSingleConfig("BaseDN"),
		Security:     security,
		SkipVerify:   ldap.readSingleConfig("SkipVerify") == "true",
	})
	if err != nil {
		utils.SendErrorResponse(w, "Error while marshalling config")
		return
	}
	utils.SendJSONResponse(w, string(config))
}

func (ldap *ldapHandler) WriteConfig(w http.ResponseWriter, r *http.Request) {
	//receive the parameter
	enabled, err := utils.PostPara(r, "enabled")
	if err != nil {
		utils.SendErrorResponse(w, "enabled field can't be empty")
		return
	}

	//allow empty fields if enabled is false
	mustBeFilled := enabled == "true"
	values := map[string]string{}
	for _, field := range []string{"bind_username", "fqdn", "base_dn"} {
		value, err := utils.PostPara(r, field)
		if err != nil && mustBeFilled {
			utils.SendErrorResponse(w, field+" field can't be empty")
			return
		}
		values[field] = value
	}

	//An empty password keeps the saved one, which is never sent to the page.
	//It belongs to the server it was entered for and is not sent to another.
	BindPassword, err := utils.PostPara(r, "bind_password")
	if err != nil {
		if values["fqdn"] == ldap.readSingleConfig("FQDN") {
			BindPassword = ldap.readSingleConfig("BindPassword")
		}
		if BindPassword == "" && mustBeFilled {
			utils.SendErrorResponse(w, "bind_password field can't be empty")
			return
		}
	}

	//Pages from before these settings existed do not send them
	security, err := utils.PostPara(r, "security")
	if err != nil {
		security = ldap.readSingleConfig("Security")
	}
	if security == "" {
		security = ldapreader.SecurityNone
	}
	if !ldapreader.ValidSecurity(security) {
		utils.SendErrorResponse(w, "unknown connection security")
		return
	}
	skipVerify, _ := utils.PostPara(r, "skip_verify")

	//write the data back to db
	for key, value := range map[string]string{
		"enabled":      strconv.FormatBool(mustBeFilled),
		"BindUsername": values["bind_username"],
		"BindPassword": BindPassword,
		"FQDN":         values["fqdn"],
		"BaseDN":       values["base_dn"],
		"Security":     security,
		"SkipVerify":   strconv.FormatBool(skipVerify == "true"),
	} {
		if err := ldap.coredb.Write("ldap", key, value); err != nil {
			utils.SendErrorResponse(w, err.Error())
			return
		}
	}

	//update the new authencation infromation
	ldap.ldapreader = newReader(ldap.coredb)

	//return ok
	utils.SendOK(w)
}

func (ldap *ldapHandler) TestConnection(w http.ResponseWriter, r *http.Request) {
	//marshall it and return the connection status
	userList, totalLength, err := ldap.getAllUser(10)
	if err != nil {
		errMessage, err := json.Marshal(syncorizeUserReturnInterface{Error: err.Error()})
		if err != nil {
			utils.SendErrorResponse(w, "{\"error\":\"Error while marshalling information\"}")
			return
		}
		utils.SendJSONResponse(w, string(errMessage))
		return
	}
	returnJSON := syncorizeUserReturnInterface{Userinfo: userList, Length: len(userList), TotalLength: totalLength, Error: ""}
	accountJSON, err := json.Marshal(returnJSON)
	if err != nil {
		errMessage, err := json.Marshal(syncorizeUserReturnInterface{Error: err.Error()})
		if err != nil {
			utils.SendErrorResponse(w, "{\"error\":\"Error while marshalling information\"}")
			return
		}
		utils.SendJSONResponse(w, string(errMessage))
		return
	}
	utils.SendJSONResponse(w, string(accountJSON))
}

func (ldap *ldapHandler) checkCurrUserAdmin(w http.ResponseWriter, r *http.Request) (bool, error) {
	//check current user is admin and new update will remove it or not
	currentLoggedInUser, err := ldap.userHandler.GetUserInfoFromRequest(w, r)
	if err != nil {
		return false, err
	}
	//A synchronization only changes accounts made from LDAP
	if !ldap.ag.IsLDAPAccount(currentLoggedInUser.Username) {
		return true, nil
	}
	ldapCurrUserInfo, err := ldap.ldapreader.GetUser(currentLoggedInUser.Username)
	if err != nil {
		return false, errors.New(err.Error() + ", probably due to your account is not in the LDAP server")
	}
	isAdmin := false
	for _, name := range groupNames(ldapCurrUserInfo) {
		//check if the LDAP group is already exists in ArOZOS system
		if group := ldap.permissionHandler.GetPermissionGroupByName(name); group != nil && group.IsAdmin {
			isAdmin = true
		}
	}
	return isAdmin, nil
}

func (ldap *ldapHandler) SynchronizeUser(w http.ResponseWriter, r *http.Request) {
	//check if suer is admin before executing the command
	//if user is admin then check if user will lost him/her's admin access
	consistencyCheck, err := ldap.checkCurrUserAdmin(w, r)
	if err != nil {
		// escape " symbol manually
		errorMsg := strings.ReplaceAll(err.Error(), "\"", "\\\"")
		utils.SendErrorResponse(w, errorMsg)
		return
	}
	if !consistencyCheck {
		utils.SendErrorResponse(w, "You will no longer become the admin after synchronizing, synchronize terminated")
		return
	}

	err = ldap.SynchronizeUserFromLDAP()
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendOK(w)
}
