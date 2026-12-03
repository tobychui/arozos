package agi

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/utils"
)

/*
	AGI Appdata Access Library
	Author: tobychui

	This library allow agi script to access files located in the web root
	*This library provide READ ONLY function*
	You cannot write to web folder due to security reasons. If you need to read write
	web root (which is not recommended), ask the user to mount it to web:/ manually
*/

var webRoot string = "./web" //The web folder root

func (g *Gateway) AppdataLibRegister() {
	err := g.RegisterLib("appdata", g.injectAppdataLibFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

func (g *Gateway) injectAppdataLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User

	vm.Set("_appdata_readfile", func(call otto.FunctionCall) otto.Value {
		relpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAppdata, err)
		}

		//Check if this is path escape
		escaped, err := static.CheckRootEscape(webRoot, filepath.Join(webRoot, relpath))
		if err != nil {
			return g.RaiseError(vm, errNameAppdata, err)
		}

		if escaped {
			return g.RaiseError(vm, errNameAppdata, errors.New("Path escape detected"))
		}

		//Check if file exists
		targetFile := filepath.Join(webRoot, relpath)
		if utils.FileExists(targetFile) && !filesystem.IsDir(targetFile) {
			content, err := os.ReadFile(targetFile)
			if err != nil {
				return g.RaiseError(vm, errNameAppdata, err)
			}

			//OK. Return the content of the file
			result, _ := vm.ToValue(string(content))
			return result
		} else if filesystem.IsDir(targetFile) {
			return g.RaiseError(vm, errNameAppdata, errors.New("Cannot read from directory"))

		} else {
			return g.RaiseError(vm, errNameAppdata, errors.New("File not exists"))
		}
	})

	vm.Set("_appdata_listdir", func(call otto.FunctionCall) otto.Value {
		relpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAppdata, err)
		}

		//Check if this is path escape
		escaped, err := static.CheckRootEscape(webRoot, filepath.Join(webRoot, relpath))
		if err != nil {
			return g.RaiseError(vm, errNameAppdata, err)
		}

		if escaped {
			return g.RaiseError(vm, errNameAppdata, errors.New("Path escape detected"))
		}

		//Check if file exists
		targetFolder := filepath.Join(webRoot, relpath)
		if utils.FileExists(targetFolder) && filesystem.IsDir(targetFolder) {
			//Glob the directory for filelist
			files, err := filepath.Glob(filepath.ToSlash(filepath.Clean(targetFolder)) + "/*")
			if err != nil {
				return g.RaiseError(vm, errNameAppdata, err)
			}

			results := []string{}
			for _, file := range files {
				rel, _ := filepath.Rel(webRoot, file)
				rel = filepath.ToSlash(rel)
				results = append(results, rel)
			}

			js, _ := json.Marshal(results)

			//OK. Return the content of the file
			result, _ := vm.ToValue(string(js))
			return result

		} else {
			return g.RaiseError(vm, errNameAppdata, errors.New("Directory not exists"))
		}
	})

	vm.Set("_appdata_getmodulelist", func(call otto.FunctionCall) otto.Value {
		if g.Option.ModuleListProvider == nil {
			result, _ := vm.ToValue("[]")
			return result
		}
		jsonStr := g.Option.ModuleListProvider(u.Username)
		result, _ := vm.ToValue(jsonStr)
		return result
	})

	//Wrap all the native code function into an imagelib class
	vm.Run(`
		var appdata = {};
		appdata.readFile = _appdata_readfile;
		appdata.listDir = _appdata_listdir;
		appdata.getModuleList = function() {
			var raw = _appdata_getmodulelist();
			if (!raw) return [];
			try { return JSON.parse(raw); } catch(e) { return []; }
		};
	`)
}
