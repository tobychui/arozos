package agi

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	AGI Backup Center library

	requirelib("backup") gives scripts the user's backups: list them, read
	how they are doing, their runs and snapshots, start a backup or a check,
	and pause or resume one. Making, changing and restoring backups stays in
	the Backup Center app.

	The host implements BackupProvider (src/backup.agi.go) and answers as
	the user who runs the script: their own backups, and everyone's for an
	administrator who asks.
*/

// BackupProvider is the Backup Center as the backup library sees it.
type BackupProvider interface {
	// Jobs lists the user's backups; all lists everyone's, for
	// administrators only.
	Jobs(username string, all bool) (interface{}, error)
	Job(username, id string) (interface{}, error)
	// Start starts a task of a backup: "backup", "verify", "pause" or
	// "resume".
	Start(username, id, task string) error
	// Runs lists the latest runs of a backup, newest first.
	Runs(username, id string, limit int) (interface{}, error)
	// Snapshots lists the snapshots of a versioned backup, newest first.
	Snapshots(username, id string) (interface{}, error)
	// Status sums up how the user's backups are doing.
	Status(username string) (interface{}, error)
}

// backupMaxRuns is the most runs backup.runs returns.
const backupMaxRuns = 200

func (g *Gateway) BackupLibRegister() {
	if err := g.RegisterLib("backup", g.injectBackupLibFunctions); err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

func (g *Gateway) injectBackupLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	p := g.Option.BackupProvider

	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameBackup, err)
	}
	user := func() (string, error) {
		if u == nil || p == nil {
			return "", errors.New("the backup library needs a signed in user")
		}
		return u.Username, nil
	}
	toJSON := func(v interface{}, err error) otto.Value {
		if err != nil {
			return raise(err)
		}
		data, err := json.Marshal(v)
		if err != nil {
			return raise(err)
		}
		value, _ := vm.ToValue(string(data))
		return value
	}
	argID := func(call otto.FunctionCall) (string, error) {
		id := strings.TrimSpace(getOttoStringArg(call, 0))
		if id == "" || id == "undefined" || id == "null" {
			return "", errors.New("give the id of a backup")
		}
		return id, nil
	}

	vm.Set("_backup_jobs", func(call otto.FunctionCall) otto.Value {
		name, err := user()
		if err != nil {
			return raise(err)
		}
		all, _ := call.Argument(0).ToBoolean()
		return toJSON(p.Jobs(name, all))
	})
	vm.Set("_backup_job", func(call otto.FunctionCall) otto.Value {
		name, err := user()
		if err != nil {
			return raise(err)
		}
		id, err := argID(call)
		if err != nil {
			return raise(err)
		}
		return toJSON(p.Job(name, id))
	})
	start := func(task string) func(call otto.FunctionCall) otto.Value {
		return func(call otto.FunctionCall) otto.Value {
			name, err := user()
			if err != nil {
				return raise(err)
			}
			id, err := argID(call)
			if err != nil {
				return raise(err)
			}
			if err := p.Start(name, id, task); err != nil {
				return raise(err)
			}
			return otto.TrueValue()
		}
	}
	vm.Set("_backup_run", start("backup"))
	vm.Set("_backup_verify", start("verify"))
	vm.Set("_backup_pause", start("pause"))
	vm.Set("_backup_resume", start("resume"))
	vm.Set("_backup_runs", func(call otto.FunctionCall) otto.Value {
		name, err := user()
		if err != nil {
			return raise(err)
		}
		id, err := argID(call)
		if err != nil {
			return raise(err)
		}
		limit := 20
		if call.Argument(1).IsNumber() {
			n, _ := call.Argument(1).ToInteger()
			limit = int(n)
		}
		if limit < 1 {
			limit = 1
		}
		if limit > backupMaxRuns {
			limit = backupMaxRuns
		}
		return toJSON(p.Runs(name, id, limit))
	})
	vm.Set("_backup_snapshots", func(call otto.FunctionCall) otto.Value {
		name, err := user()
		if err != nil {
			return raise(err)
		}
		id, err := argID(call)
		if err != nil {
			return raise(err)
		}
		return toJSON(p.Snapshots(name, id))
	})
	vm.Set("_backup_status", func(call otto.FunctionCall) otto.Value {
		name, err := user()
		if err != nil {
			return raise(err)
		}
		return toJSON(p.Status(name))
	})

	vm.Run(`
		var backup = {};
		backup._call = function(fn, args){
			var out = fn.apply(null, args);
			return (typeof out == "string") ? JSON.parse(out) : out;
		};
		backup.jobs = function(all){ return backup._call(_backup_jobs, [all === true]); };
		backup.job = function(id){ return backup._call(_backup_job, [id]); };
		backup.run = function(id){ return _backup_run(id); };
		backup.verify = function(id){ return _backup_verify(id); };
		backup.pause = function(id){ return _backup_pause(id); };
		backup.resume = function(id){ return _backup_resume(id); };
		backup.runs = function(id, limit){ return backup._call(_backup_runs, [id, (typeof limit == "number") ? limit : 20]); };
		backup.snapshots = function(id){ return backup._call(_backup_snapshots, [id]); };
		backup.status = function(){ return backup._call(_backup_status, []); };
	`)
}
