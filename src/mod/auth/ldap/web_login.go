package ldap

import (
	"encoding/json"
	"html"
	"net/http"
	"net/url"
	"strconv"

	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/utils"
)

// LOGIN related function
// functions basically same as arozos's original function
func (ldap *ldapHandler) HandleLoginPage(w http.ResponseWriter, r *http.Request) {
	if !ldap.isEnabled() {
		utils.SendTextResponse(w, "LDAP not enabled.")
		return
	}
	//load the template from file and inject necessary variables
	red, _ := utils.GetPara(r, "redirect")

	//Append the redirection addr into the template
	imgsrc := "./web/" + ldap.iconSystem
	if !utils.FileExists(imgsrc) {
		imgsrc = "./web/img/public/auth_icon.png"
	}
	imageBase64, _ := utils.LoadImageAsBase64(imgsrc)
	parsedPage, err := utils.Templateload("web/login.html", map[string]string{
		"redirection_addr": utils.EscapeJSString(utils.SafeRedirect(red, r.Host)),
		"usercount":        strconv.Itoa(ldap.ag.GetUserCounts()),
		"service_logo":     imageBase64,
		"login_addr":       "system/auth/ldap/login",
	})
	if err != nil {
		panic("Error. Unable to parse login page. Is web directory data exists?")
	}
	w.Header().Add("Content-Type", "text/html; charset=UTF-8")
	w.Write([]byte(parsedPage))
}

func (ldap *ldapHandler) HandleNewPasswordPage(w http.ResponseWriter, r *http.Request) {
	if !ldap.isEnabled() {
		utils.SendTextResponse(w, "LDAP not enabled.")
		return
	}
	//get the parameter from the request
	acc, err := utils.GetPara(r, "username")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	displayname, err := utils.GetPara(r, "displayname")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	key, err := utils.GetPara(r, "authkey")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	//init the web interface
	imgsrc := "./web/" + ldap.iconSystem
	if !utils.FileExists(imgsrc) {
		imgsrc = "./web/img/public/auth_icon.png"
	}
	imageBase64, _ := utils.LoadImageAsBase64(imgsrc)
	template, err := utils.Templateload("system/ldap/newPasswordTemplate.html", map[string]string{
		"vendor_logo":  imageBase64,
		"username":     utils.EscapeJSString(acc),
		"display_name": html.EscapeString(displayname),
		"key":          utils.EscapeJSString(key),
	})
	if err != nil {
		logger.PrintAndLog("Ldap", "Unable to load the page to set a password", err)
		utils.SendErrorResponse(w, "This page is not available")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=UTF-8")
	w.Write([]byte(template))
}

func (ldap *ldapHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	if !ldap.isEnabled() {
		utils.SendTextResponse(w, "LDAP not enabled.")
		return
	}
	//Get username from request using POST mode
	username, err := utils.PostPara(r, "username")
	if err != nil {
		//Username not defined
		logger.PrintAndLog("Ldap", "[System Auth] Someone trying to login with username: "+username, nil)
		//Write to log
		ldap.ag.Logger.LogAuth(r, false)
		utils.SendErrorResponse(w, "Username not defined or empty.")
		return
	}

	//Get password from request using POST mode
	password, err := utils.PostPara(r, "password")
	if err != nil {
		//Password not defined
		ldap.ag.Logger.LogAuth(r, false)
		utils.SendErrorResponse(w, "Password not defined or empty.")
		return
	}

	//Get rememberme settings
	rememberme := false
	rmbme, _ := utils.PostPara(r, "rmbme")
	if rmbme == "true" {
		rememberme = true
	}

	//Wrong passwords and blocked addresses are treated as on the login page
	if ok, wait := ldap.ag.ExpDelayHandler.AllowImmediateAccess(username, r); !ok {
		ldap.ag.ExpDelayHandler.AddUserRetrycount(username, r)
		utils.SendErrorResponse(w, "Too many request! Next retry in "+strconv.Itoa(int(wait))+" seconds")
		return
	}
	if ok, err := ldap.ag.ValidateLoginRequest(w, r); !ok {
		reason := "This address may not sign in"
		if err != nil {
			reason = err.Error()
		}
		ldap.ag.Logger.LogAuth(r, false)
		utils.SendErrorResponse(w, reason)
		return
	}

	//Check the database and see if this user is in the database
	passwordCorrect, err := ldap.ldapreader.Authenticate(username, password)
	if err != nil {
		ldap.ag.Logger.LogAuth(r, false)
		utils.SendErrorResponse(w, "Unable to connect to LDAP server")
		logger.PrintAndLog("Ldap", "LDAP Authentication error, "+err.Error(), nil)
		return
	}
	//The database contain this user information. Check its password if it is correct
	if passwordCorrect {
		//Password correct
		ldap.ag.ExpDelayHandler.ResetUserRetryCount(username, r)
		//if user not exist then redirect to create pwd screen
		if !ldap.ag.UserExists(username) {
			authkey := ldap.syncdb.Store(username)
			page := "system/auth/ldap/newPassword?" + url.Values{
				"username":    {username},
				"displayname": {username},
				"authkey":     {authkey},
			}.Encode()
			js, _ := json.Marshal(map[string]string{"redirect": page})
			utils.SendJSONResponse(w, string(js))
		} else if !ldap.ag.IsLDAPAccount(username) {
			//The directory has an entry of this name, but the account was not
			//made from it, so the directory's password does not open it
			logger.PrintAndLog("Ldap", username+" is not an LDAP account, sign in refused", nil)
			ldap.ag.Logger.LogAuth(r, false)
			utils.SendErrorResponse(w, "This account was not created with LDAP. Please use the normal login page.")
		} else {
			// Set user as authenticated
			ldap.ag.LoginUserByRequest(w, r, username, rememberme)
			//Print the login message to console
			logger.PrintAndLog("Ldap", username+" logged in.", nil)
			ldap.ag.Logger.LogAuth(r, true)
			utils.SendOK(w)
		}
	} else {
		//Password incorrect
		ldap.ag.ExpDelayHandler.AddUserRetrycount(username, r)
		logger.PrintAndLog("Ldap", username+" has entered an invalid username or password", nil)
		utils.SendErrorResponse(w, "Invalid username or password")
		ldap.ag.Logger.LogAuth(r, false)
		return
	}
}

func (ldap *ldapHandler) HandleSetPassword(w http.ResponseWriter, r *http.Request) {
	if !ldap.isEnabled() {
		utils.SendTextResponse(w, "LDAP not enabled.")
		return
	}
	//get paramters from request
	username, err := utils.PostPara(r, "username")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	password, err := utils.PostPara(r, "password")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	authkey, err := utils.PostPara(r, "authkey")
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}

	//check if the input key matches the database's username
	isValid := ldap.syncdb.Read(authkey) == username
	ldap.syncdb.Delete(authkey) // remove the key, aka key is one time use only
	//if db data match the username, proceed
	if isValid {
		//if not exists
		if !ldap.ag.UserExists(username) {
			//get the user from ldap server
			ldapUser, err := ldap.ldapreader.GetUser(username)
			if err != nil {
				utils.SendErrorResponse(w, err.Error())
				return
			}
			//convert the ldap usergroup to arozos usergroup
			convertedInfo := ldap.convertGroup(ldapUser)
			//create user account and login
			if err := ldap.ag.CreateUserAccount(username, password, convertedInfo.EquivGroup); err != nil {
				utils.SendErrorResponse(w, "This LDAP account cannot be used here: "+err.Error())
				return
			}
			if err := ldap.ag.MarkLDAPAccount(username); err != nil {
				//Without the mark it only works on the normal login page
				logger.PrintAndLog("Ldap", "Unable to mark "+username+" as an LDAP account", err)
			}
			ldap.ag.Logger.LogAuth(r, true)
			ldap.ag.LoginUserByRequest(w, r, username, false)
			utils.SendOK(w)
			return
		} else {
			//if exist then return error
			utils.SendErrorResponse(w, "User exists, please contact the system administrator if you believe this is an error.")
			return
		}
	} else {
		utils.SendErrorResponse(w, "Improper key detected")
		logger.PrintAndLog("Ldap", r.RemoteAddr+" attempted to use invaild key to create new user but failed", nil)
		return
	}
}

// HandleCheckLDAP check if ldap is enabled
func (ldap *ldapHandler) HandleCheckLDAP(w http.ResponseWriter, r *http.Request) {
	type returnFormat struct {
		Enabled bool `json:"enabled"`
	}
	json, err := json.Marshal(returnFormat{Enabled: ldap.isEnabled()})
	if err != nil {
		utils.SendErrorResponse(w, "Error occurred while marshalling JSON response")
	}
	utils.SendJSONResponse(w, string(json))
}
