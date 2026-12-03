package agi

import (
	"io"
	"net/http"

	"github.com/robertkrimen/otto"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	AGI Serverless Request Handler

	This script allow AGI script to access raw GET / POST parameters for serverless applications
	Author: tobychui
*/

func (g *Gateway) injectServerlessFunctions(vm *otto.Otto, scriptFile string, scriptScope string, u *user.User, r *http.Request) {
	vm.Set("REQ_METHOD", r.Method)

	//getPara / postPara(key) => the parameter, null when the request did not send it
	vm.Set("getPara", func(call otto.FunctionCall) otto.Value {
		key, _ := call.Argument(0).ToString()
		if key == "" {
			return otto.NullValue()
		}
		value, err := utils.GetPara(r, key)
		if err != nil {
			return otto.NullValue()
		}

		r, err := vm.ToValue(value)
		if err != nil {
			return otto.NullValue()
		}

		return r
	})
	vm.Set("postPara", func(call otto.FunctionCall) otto.Value {
		key, _ := call.Argument(0).ToString()
		if key == "" {
			return otto.NullValue()
		}
		value, err := utils.PostPara(r, key)
		if err != nil {
			return otto.NullValue()
		}

		r, err := vm.ToValue(value)
		if err != nil {
			return otto.NullValue()
		}

		return r
	})
	//readBody() => the request body, null for a request without one
	vm.Set("readBody", func(call otto.FunctionCall) otto.Value {
		if r.Body == nil {
			return otto.NullValue()
		}

		bodyContent, err := io.ReadAll(r.Body)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		r, _ := vm.ToValue(string(bodyContent))
		return r
	})
}
