package agi

/*
	AGI Request Fields

	Every field a request posts becomes a global variable of the script it
	calls. This file does that without letting a request replace what the
	gateway itself put into the VM: a script has to be able to trust USERNAME.
*/

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"sort"
	"strings"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/info/logger"
)

// postDataGlobal holds the raw body of a JSON request. Scripts take its
// presence as proof that the request was JSON, which a form of another website
// cannot send.
const postDataGlobal = "POST_data"

// reservedGlobals are names the gateway sets in some scripts only, so that a
// request cannot claim them in the others.
var reservedGlobals = map[string]bool{
	postDataGlobal:    true,
	"PARENT_DETACHED": true,
	"PARENT_PAYLOAD":  true,
	"REQ_METHOD":      true,
	"getPara":         true,
	"postPara":        true,
	"readBody":        true,
}

// injectRequestFields sets the fields a request posted as globals. Call it
// after everything else was injected: a name that exists by then belongs to the
// gateway, and a field using it is left out. It returns the names left out.
func injectRequestFields(vm *otto.Otto, r *http.Request) ([]string, error) {
	fields := map[string]interface{}{}
	if isJSONRequest(r) {
		body := []byte{}
		if r.Body != nil {
			body, _ = io.ReadAll(r.Body)
		}
		//A body that is not an object has no fields, only POST_data
		json.Unmarshal(body, &fields) //nolint:errcheck
		if err := vm.Set(postDataGlobal, string(body)); err != nil {
			return nil, err
		}
	} else {
		r.ParseForm() //nolint:errcheck // whatever could be read is used
		for name, values := range r.PostForm {
			if len(values) == 1 {
				fields[name] = values[0]
			} else {
				fields[name] = values
			}
		}
	}
	if len(fields) == 0 {
		return nil, nil
	}

	exists, err := vm.Run(`(function (global, has) {
		return function (name) { return has.call(global, name); };
	})(this, Object.prototype.hasOwnProperty)`)
	if err != nil {
		return nil, err
	}

	refused := []string{}
	for name, value := range fields {
		if !reservedGlobals[name] {
			taken, err := exists.Call(otto.UndefinedValue(), name)
			if err != nil {
				return refused, err
			}
			if isTaken, err := taken.ToBoolean(); err == nil && !isTaken {
				vm.Set(name, value)
				continue
			}
		}
		refused = append(refused, name)
	}
	sort.Strings(refused)
	return refused, nil
}

// isJSONRequest tells whether the body is declared as JSON. The type has to
// match exactly: a browser sends "text/plain; a=application/json" to another
// website without asking that website first, but never application/json.
func isJSONRequest(r *http.Request) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil && !errors.Is(err, mime.ErrInvalidMediaParameter) {
		return false
	}
	return mediaType == "application/json"
}

// logRefusedFields tells the developer of a page why a field did not arrive.
func logRefusedFields(refused []string, execID string, scriptFile string, username string) {
	if len(refused) == 0 {
		return
	}
	const most = 5
	names := []string{}
	for i, name := range refused {
		if i == most {
			names = append(names, fmt.Sprintf("and %d more", len(refused)-most))
			break
		}
		names = append(names, fmt.Sprintf("%.40q", name))
	}
	logger.PrintAndLog("Agi", fmt.Sprintf("[AGI][%s] Left out request fields named like a global of the gateway: %s (script: %s, user: %s)", execID, strings.Join(names, ", "), scriptFile, username), nil)
}
