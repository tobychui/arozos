package utils

import (
	"encoding/json"
	"net/url"
	"strings"
)

/*
	webpage.go

	Values from a request that end up inside a page template. Templateload
	inserts them as they are, so they have to be made safe first.
*/

// EscapeJSString makes a value safe between the quotes of a string in a
// script of an HTML page. <, > and & are escaped as well, so the value
// cannot end the script element.
func EscapeJSString(value string) string {
	quoted, err := json.Marshal(value)
	if err != nil || len(quoted) < 2 {
		return ""
	}
	//A single quote would end a '...' string
	return strings.ReplaceAll(string(quoted[1:len(quoted)-1]), "'", `\u0027`)
}

// SafeRedirect returns the address a login page may send the browser to: a
// path on this server, or an absolute address of the same host. Anything
// else, such as javascript: or another site, becomes "".
func SafeRedirect(target string, host string) string {
	//Browsers read a backslash as a slash, which would hide another host
	if target == "" || strings.Contains(target, "\\") {
		return ""
	}
	u, err := url.Parse(target)
	if err != nil {
		return ""
	}
	if u.Scheme == "" && u.Host == "" && u.Opaque == "" && !strings.HasPrefix(target, "//") {
		return target
	}
	if (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && strings.EqualFold(u.Host, host) {
		return target
	}
	return ""
}
