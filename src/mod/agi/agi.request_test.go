package agi

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/robertkrimen/otto"
)

// requestVM is a VM as a script of the user "amy" gets it
func requestVM(t *testing.T) *otto.Otto {
	t.Helper()
	vm := otto.New()
	dbGateway(t).injectStandardLibs(vm, "web/App/run.agi", "web")
	vm.Set("USERNAME", "amy")
	vm.Set("userIsAdmin", func(call otto.FunctionCall) otto.Value { return otto.FalseValue() })
	return vm
}

func postRequest(contentType string, body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/system/ajgi/interface?script=App/run.agi", strings.NewReader(body))
	r.Header.Set("Content-Type", contentType)
	return r
}

const formType = "application/x-www-form-urlencoded"

func TestInjectRequestFields(t *testing.T) {
	tests := []struct {
		name        string
		contentType string
		body        string
		script      string
		want        string
		refused     []string
	}{
		{"form fields", formType, "name=Bob&age=3", `name + "/" + age`, "Bob/3", nil},
		{"a field sent twice", formType, "tag=a&tag=b", `tag.length + tag[1]`, "2b", nil},
		{"JSON fields", "application/json", `{"name":"Bob","list":[1,2]}`, `name + list.length + POST_data.length`, "Bob227", nil},
		{"JSON with a charset", "application/json; charset=utf-8", `{"a":"x"}`, `a + POST_data`, `x{"a":"x"}`, nil},
		{"JSON that is no object", "application/json", `[1]`, `POST_data`, "[1]", nil},
		{"broken JSON", "application/json", `{"a":`, `typeof a + POST_data`, `undefined{"a":`, nil},
		{"no fields", formType, "", `typeof POST_data`, "undefined", nil},

		{"another user by form", formType, "USERNAME=root&a=1", `USERNAME + a`, "amy1", []string{"USERNAME"}},
		{"another user by JSON", "application/json", `{"USERNAME":"root"}`, `USERNAME`, "amy", []string{"USERNAME"}},
		{"a function of the gateway", formType, "userIsAdmin=1&requirelib2=1", `String(userIsAdmin())`, "false", []string{"userIsAdmin"}},
		{"the response", formType, "HTTP_RESP=x&HTTP_HEADER=text/html", `HTTP_RESP + HTTP_HEADER`, "text/plain", []string{"HTTP_HEADER", "HTTP_RESP"}},
		{"JavaScript itself", "application/json", `{"JSON":1,"Object":{},"globalThis":2}`, `typeof JSON.parse + typeof Object.keys`, "functionfunction", []string{"JSON", "Object", "globalThis"}},
		{"names of other scripts", formType, "PARENT_DETACHED=true&PARENT_PAYLOAD=x&REQ_METHOD=GET", `typeof PARENT_DETACHED + typeof PARENT_PAYLOAD + typeof REQ_METHOD`, "undefinedundefinedundefined", []string{"PARENT_DETACHED", "PARENT_PAYLOAD", "REQ_METHOD"}},

		{"a form that claims to be JSON", formType, "POST_data=" + url.QueryEscape(`{"script":"1"}`), `typeof POST_data`, "undefined", []string{"POST_data"}},
		{"JSON that sets the raw body", "application/json", `{"POST_data":"x"}`, `POST_data`, `{"POST_data":"x"}`, []string{"POST_data"}},
		{"JSON sent as text", "text/plain", `{"a":1}`, `typeof a + typeof POST_data`, "undefinedundefined", nil},
		{"JSON in a parameter of the type", "text/plain; a=application/json", `{"a":1}`, `typeof a + typeof POST_data`, "undefinedundefined", nil},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			vm := requestVM(t)
			refused, err := injectRequestFields(vm, postRequest(test.contentType, test.body))
			if err != nil {
				t.Fatal(err)
			}
			if len(refused)+len(test.refused) > 0 && !reflect.DeepEqual(refused, test.refused) {
				t.Errorf("left out %q, want %q", refused, test.refused)
			}
			got, err := vm.Run(test.script)
			if err != nil {
				t.Fatal(err)
			}
			if got.String() != test.want {
				t.Errorf("%s = %q, want %q", test.script, got.String(), test.want)
			}
		})
	}
}

func TestIsJSONRequest(t *testing.T) {
	tests := map[string]bool{
		"application/json":                true,
		"Application/JSON; charset=UTF-8": true,
		"application/json; charset":       true,
		"":                                false,
		"text/plain":                      false,
		"text/plain; a=application/json":  false,
		"text/plain, application/json":    false,
		"multipart/form-data; boundary=application/json": false,
	}
	for contentType, want := range tests {
		if got := isJSONRequest(postRequest(contentType, "")); got != want {
			t.Errorf("isJSONRequest(%q) = %v, want %v", contentType, got, want)
		}
	}
}
