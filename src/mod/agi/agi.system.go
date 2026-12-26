package agi

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/robertkrimen/otto"
	uuid "github.com/satori/go.uuid"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/utils"
)

// injectStandardLibs injects system constants and core functions into the Otto VM.
// It generates a UUIDv4 execution ID, sets it as EXECUTION_ID on the VM, and
// returns it so callers can include it in external log messages.
func (g *Gateway) injectStandardLibs(vm *otto.Otto, scriptFile string, scriptScope string) string {
	//Define system core modules and definations
	sysdb := g.Option.UserHandler.GetDatabase()

	// Generate a unique ID for this script invocation.
	execID := uuid.NewV4().String()

	//Define VM global variables
	vm.Set("BUILD_VERSION", g.Option.BuildVersion)
	vm.Set("INTERNAL_VERSION", g.Option.InternalVersion)
	vm.Set("LOADED_MODULES", g.Option.LoadedModule)
	vm.Set("LOADED_STORAGES", g.Option.UserHandler.GetStoragePool())
	vm.Set("__FILE__", scriptFile)
	vm.Set("HTTP_RESP", "")
	vm.Set("HTTP_HEADER", "text/plain")

	// EXECUTION_ID is a UUIDv4 that uniquely identifies this script invocation.
	// Available in every AGI script — use it for log correlation, deduplication, etc.
	vm.Set("EXECUTION_ID", execID)

	// Override otto's built-in console.log (which maps to fmt.Println) so that
	// script output goes through the structured logger and carries the execID.
	// Use the system-wide logger (with file output) when available; fall back to
	// a tmp stdout-only logger if the Gateway was created without one.
	scriptLogger := g.Option.Logger
	if scriptLogger == nil {
		scriptLogger, _ = logger.NewTmpLogger()
	}
	vm.Set("_agi_console_log", func(call otto.FunctionCall) otto.Value {
		parts := make([]string, 0, len(call.ArgumentList))
		for _, arg := range call.ArgumentList {
			str, _ := arg.ToString()
			parts = append(parts, str)
		}
		scriptLogger.PrintAndLog("AGI", "["+execID+"] "+strings.Join(parts, " "), nil)
		return otto.UndefinedValue()
	})
	vm.Run(`var console = { log: _agi_console_log, warn: _agi_console_log, error: _agi_console_log, info: _agi_console_log };`) //nolint:errcheck

	// Make indexOf / lastIndexOf with a start position and search() count
	// characters on non-ASCII text (agi.strings.go), and add the built-ins
	// of newer JavaScript that Otto lacks (agi.polyfill.js)
	if err := installJSExtensions(vm); err != nil {
		logger.PrintAndLog("Agi", "could not install the JavaScript extensions", err)
	}

	//Response related
	vm.Set("sendResp", func(call otto.FunctionCall) otto.Value {
		argString, _ := call.Argument(0).ToString()
		vm.Set("HTTP_RESP", argString)
		return otto.Value{}
	})

	vm.Set("echo", func(call otto.FunctionCall) otto.Value {
		argString, _ := call.Argument(0).ToString()
		currentResp, err := vm.Get("HTTP_RESP")
		if err != nil {
			vm.Set("HTTP_RESP", argString)
		} else {
			currentRespText, err := currentResp.ToString()
			if err != nil {
				//Unable to parse this as string. Overwrite response
				vm.Set("HTTP_RESP", argString)
			}
			vm.Set("HTTP_RESP", currentRespText+argString)
		}

		return otto.Value{}
	})

	vm.Set("sendOK", func(call otto.FunctionCall) otto.Value {
		vm.Set("HTTP_RESP", "ok")
		return otto.Value{}
	})

	vm.Set("_sendJSONResp", func(call otto.FunctionCall) otto.Value {
		argString, _ := call.Argument(0).ToString()
		vm.Set("HTTP_HEADER", "application/json")
		vm.Set("HTTP_RESP", argString)
		return otto.Value{}
	})

	vm.Run(`
		sendJSONResp = function(object){
			if (typeof(object) === "object"){
				_sendJSONResp(JSON.stringify(object));
			}else{
				_sendJSONResp(object);
			}
		}
	`)

	vm.Set("addNightlyTask", func(call otto.FunctionCall) otto.Value {
		scriptPath, _ := call.Argument(0).ToString() //From web directory
		if !static.IsValidAGIScript(scriptPath) {
			return g.RaiseError(vm, errNameAGI, errors.New("not an AGI script: "+scriptPath))
		}
		g.NightlyScripts = append(g.NightlyScripts, scriptPath)
		return otto.TrueValue()
	})

	//Database related
	//newDBTableIfNotExists(tableName)
	vm.Set("newDBTableIfNotExists", func(call otto.FunctionCall) otto.Value {
		tableName, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		//Create the table with given tableName
		if err := g.checkDBTable(tableName, false); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if err := sysdb.NewTable(tableName); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return otto.TrueValue()
	})

	vm.Set("DBTableExists", func(call otto.FunctionCall) otto.Value {
		tableName, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		//Create the table with given tableName
		if sysdb.TableExists(tableName) {
			return otto.TrueValue()
		}

		return otto.FalseValue()
	})

	//dropDBTable(tablename)
	vm.Set("dropDBTable", func(call otto.FunctionCall) otto.Value {
		tableName, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if err := g.checkDBTable(tableName, true); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if err := sysdb.DropTable(tableName); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return otto.TrueValue()
	})

	//writeDBItem(tablename, key, value) => return true when suceed
	vm.Set("writeDBItem", func(call otto.FunctionCall) otto.Value {
		tableName, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}

		//Check if the tablename is reserved
		if err := g.checkDBTable(tableName, true); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		keyString, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		valueString, err := call.Argument(2).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if err := sysdb.Write(tableName, keyString, valueString); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return otto.TrueValue()
	})

	//readDBItem(tablename, key) => value, "" for a key that is not set and
	//false for a table that does not exist yet (nothing stored), throws for a
	//reserved table
	vm.Set("readDBItem", func(call otto.FunctionCall) otto.Value {
		tableName, _ := call.Argument(0).ToString()
		keyString, _ := call.Argument(1).ToString()
		if err := g.checkDBTable(tableName, false); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if !sysdb.TableExists(tableName) {
			return otto.FalseValue()
		}
		returnValue := ""
		sysdb.Read(tableName, keyString, &returnValue)
		reply, _ := vm.ToValue(returnValue)
		return reply
	})

	//listDBTable(tablename) => {key: value}, false for a table that does not
	//exist yet, throws for a reserved table
	vm.Set("listDBTable", func(call otto.FunctionCall) otto.Value {
		tableName, _ := call.Argument(0).ToString()
		if err := g.checkDBTable(tableName, false); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if !sysdb.TableExists(tableName) {
			return otto.FalseValue()
		}
		entries, err := sysdb.ListTable(tableName)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		returnValue := map[string]string{}
		for _, keypairs := range entries {
			//Decode the string
			result := ""
			json.Unmarshal(keypairs[1], &result)
			returnValue[string(keypairs[0])] = result
		}
		r, err := vm.ToValue(returnValue)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return r
	})

	//deleteDBItem(tablename, key) => true, throws on failure
	vm.Set("deleteDBItem", func(call otto.FunctionCall) otto.Value {
		tableName, _ := call.Argument(0).ToString()
		keyString, _ := call.Argument(1).ToString()
		if err := g.checkDBTable(tableName, true); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		if err := sysdb.Delete(tableName, keyString); err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return otto.TrueValue()
	})

	//Module registry
	vm.Set("registerModule", func(call otto.FunctionCall) otto.Value {
		jsonModuleConfig, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}

		//Parse the module config JSON to convert relative paths to absolute paths
		var moduleConfig map[string]interface{}
		err = json.Unmarshal([]byte(jsonModuleConfig), &moduleConfig)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}

		//Get the module directory from the script file path
		//For example: ./web/Label Maker/init.agi -> Label Maker
		sourceFolder := ""
		if scriptFile != "" && scriptScope != "" {
			moduleDir := static.GetScriptRoot(scriptFile, scriptScope)
			sourceFolder = static.ScriptSourceFolder(scriptFile, scriptScope)

			//Convert relative paths to absolute paths for IconPath, StartDir, and LaunchFWDir
			pathFields := []string{"IconPath", "StartDir", "LaunchFWDir", "LaunchEmb"}
			for _, field := range pathFields {
				if value, exists := moduleConfig[field]; exists {
					if strValue, ok := value.(string); ok && strValue != "" {
						//Check if the path is relative (doesn't start with module name)
						if !filepath.IsAbs(strValue) && !strings.HasPrefix(strValue, moduleDir+"/") {
							//Convert relative path to absolute path
							moduleConfig[field] = filepath.ToSlash(filepath.Join(moduleDir, strValue))
						}
					}
				}
			}

			//Re-encode the modified config
			modifiedJSON, err := json.Marshal(moduleConfig)
			if err != nil {
				return g.RaiseError(vm, errNameAGI, err)
			}
			jsonModuleConfig = string(modifiedJSON)
		}

		//Try to decode it to a module Info
		err = g.Option.ModuleRegisterParser(sourceFolder, jsonModuleConfig)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		return otto.Value{}
	})

	// registerExtensionIcon(ext, iconPath) — lets init.agi scripts publish a
	// per-extension fallback icon shown by the file manager when no thumbnail
	// can be generated (e.g. for application specific project formats).
	// iconPath may be relative to the module directory (e.g. "./img/file.png").
	vm.Set("registerExtensionIcon", func(call otto.FunctionCall) otto.Value {
		ext, err := call.Argument(0).ToString()
		if err != nil || ext == "" {
			return g.RaiseError(vm, errNameAGI, errors.New("registerExtensionIcon: extension not given"))
		}
		iconPath, err := call.Argument(1).ToString()
		if err != nil || iconPath == "" {
			return g.RaiseError(vm, errNameAGI, errors.New("registerExtensionIcon: icon path not given"))
		}

		if scriptFile != "" && scriptScope != "" {
			moduleDir := static.GetScriptRoot(scriptFile, scriptScope)
			if !filepath.IsAbs(iconPath) && !strings.HasPrefix(iconPath, moduleDir+"/") {
				iconPath = filepath.ToSlash(filepath.Join(moduleDir, iconPath))
			}
		}

		if g.Option.ExtIconRegisterParser != nil {
			g.Option.ExtIconRegisterParser(ext, iconPath)
		}
		return otto.TrueValue()
	})

	//Package Executation. Only usable when called to a given script File.
	if scriptFile != "" && scriptScope != "" {
		//Package request --> Install linux package if not exists
		vm.Set("requirepkg", func(call otto.FunctionCall) otto.Value {
			return g.RaiseError(vm, errNameAGI, errors.New("requirepkg has been deprecated in agi v3.0"))
		})

		//Exec required pkg with permission control
		vm.Set("execpkg", func(call otto.FunctionCall) otto.Value {
			return g.RaiseError(vm, errNameAGI, errors.New("execpkg has been deprecated in agi v3.0"))
		})

		//Include another js in runtime
		vm.Set("includes", func(call otto.FunctionCall) otto.Value {
			//Check if the pkg is already registered
			scriptName, err := call.Argument(0).ToString()
			if err != nil {
				return g.RaiseError(vm, errNameAGI, err)
			}

			//Check if it is calling itself
			if filepath.Base(scriptFile) == filepath.Base(scriptName) {
				return g.RaiseError(vm, errNameAGI, errors.New("includes: a script cannot include itself"))
			}

			//Check if the script file exists
			targetScriptPath := filepath.ToSlash(filepath.Join(filepath.Dir(scriptFile), scriptName))
			if !utils.FileExists(targetScriptPath) {
				return g.RaiseError(vm, errNameAGI, errors.New("includes: script not found: "+scriptName))
			}

			//Run the script
			scriptContent, err := os.ReadFile(targetScriptPath)
			if err != nil {
				return g.RaiseError(vm, errNameAGI, err)
			}
			_, err = vm.Run(string(scriptContent))
			if err != nil {
				//Script execution failed
				return g.RaiseError(vm, errNameAGI, fmt.Errorf("includes: %s failed: %s", scriptName, err.Error()))
			}

			return otto.TrueValue()
		})

	}

	//Delay, sleep given ms
	vm.Set("delay", func(call otto.FunctionCall) otto.Value {
		delayTime, err := call.Argument(0).ToInteger()
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		g.scriptSleep(vm, time.Duration(delayTime)*time.Millisecond)
		return otto.TrueValue()
	})

	//Exit
	vm.Set("exit", func(call otto.FunctionCall) otto.Value {
		select {
		case vm.Interrupt <- func() {
			if rec := g.runningScript(vm); rec != nil && rec.reason() != nil {
				rec.interrupt() //stopped at the same moment
			}
			panic(errExitcall)
		}:
		default: //already being stopped, or a script that cannot be ended early
		}
		return otto.NullValue()
	})

	return execID
}
