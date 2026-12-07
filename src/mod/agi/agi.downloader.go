package agi

/*
	AGI Downloader Library
	Author: tobychui

	Gives AGI scripts the server side download manager of mod/downloader:
	web (several connections, resume), FTP / FTPS, SFTP, magnet links and
	.torrent files. Downloads run on the server, so they continue after the
	page that started them closes and after a restart.

	Usage (from an AGI script):
		requirelib("downloader");
		var task = downloader.add({url: "https://example.com/file.iso", folder: "user:/Download/"});
		var list = downloader.list();      //{tasks: [...], stats: {...}}
		downloader.pause(task.id);
		downloader.resume(task.id);
		downloader.remove(task.id, false); //true also deletes the downloaded file

	Every download belongs to the calling user; another user's downloads are
	never visible. Folders are ArozOS virtual paths and are permission
	checked. Failures throw a DownloaderError.
*/

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/downloader"
	"imuslab.com/arozos/mod/info/logger"
)

const downloaderMaxTorrentFile = 10 << 20

func (g *Gateway) DownloaderLibRegister() {
	err := g.RegisterLib("downloader", g.injectDownloaderFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// downloaderAddOptions is the options object of downloader.add and
// downloader.probe.
type downloaderAddOptions struct {
	downloader.AddRequest
	Torrent     string `json:"torrent"`     //.torrent file contents, base64 (a data: URL is fine)
	TorrentPath string `json:"torrentPath"` //.torrent file on the user's drives
}

func (g *Gateway) injectDownloaderFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	m := g.Option.DownloadManager

	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameDownloader, err)
	}
	toJSON := func(v interface{}) otto.Value {
		data, err := json.Marshal(v)
		if err != nil {
			return raise(err)
		}
		value, _ := vm.ToValue(string(data))
		return value
	}
	argJSON := func(call otto.FunctionCall, index int, target interface{}) error {
		raw := getOttoStringArg(call, index)
		if raw == "" || raw == "undefined" || raw == "null" {
			return nil
		}
		if err := json.Unmarshal([]byte(raw), target); err != nil {
			return errors.New("invalid options: " + err.Error())
		}
		return nil
	}
	argID := func(call otto.FunctionCall) string {
		return strings.TrimSpace(getOttoStringArg(call, 0))
	}

	//request turns the script's options into an AddRequest, reading a
	//.torrent file from the user's drives when one is named
	request := func(call otto.FunctionCall) (downloader.AddRequest, error) {
		opts := downloaderAddOptions{}
		if err := argJSON(call, 0, &opts); err != nil {
			return opts.AddRequest, err
		}
		req := opts.AddRequest
		switch {
		case opts.TorrentPath != "":
			if !u.CanRead(opts.TorrentPath) {
				return req, errors.New("Path access denied: " + opts.TorrentPath)
			}
			fsh, rpath, err := static.VirtualPathToRealPath(opts.TorrentPath, u)
			if err != nil {
				return req, err
			}
			if fsh.FileSystemAbstraction.GetFileSize(rpath) > downloaderMaxTorrentFile {
				return req, errors.New("This .torrent file is too large")
			}
			data, err := fsh.FileSystemAbstraction.ReadFile(rpath)
			if err != nil {
				return req, err
			}
			req.Torrent = data
		case opts.Torrent != "":
			encoded := opts.Torrent
			if i := strings.Index(encoded, ","); strings.HasPrefix(encoded, "data:") && i > 0 {
				encoded = encoded[i+1:]
			}
			data, err := base64.StdEncoding.DecodeString(encoded)
			if err != nil {
				return req, errors.New("The .torrent file is not valid base64")
			}
			if len(data) > downloaderMaxTorrentFile {
				return req, errors.New("This .torrent file is too large")
			}
			req.Torrent = data
		}
		return req, nil
	}

	// downloader.add(options) => task
	vm.Set("_downloader_add", func(call otto.FunctionCall) otto.Value {
		req, err := request(call)
		if err != nil {
			return raise(err)
		}
		folder := strings.TrimSpace(req.Folder)
		if folder != "" && !u.CanWrite(folder) {
			return g.raisePermissionDenied(vm, folder)
		}
		task, err := m.Add(u.Username, req)
		if err != nil {
			return raise(err)
		}
		return toJSON(task)
	})

	// downloader.probe(options) => what the link would download
	vm.Set("_downloader_probe", func(call otto.FunctionCall) otto.Value {
		req, err := request(call)
		if err != nil {
			return raise(err)
		}
		parent := context.Background()
		if payload.Request != nil {
			parent = payload.Request.Context()
		}
		ctx, cancel := context.WithTimeout(parent, 30*time.Second)
		defer cancel()
		result, err := m.Probe(ctx, u.Username, req)
		if err != nil {
			return raise(err)
		}
		return toJSON(result)
	})

	// downloader.list() => {tasks, stats}
	vm.Set("_downloader_list", func(call otto.FunctionCall) otto.Value {
		return toJSON(map[string]interface{}{
			"tasks": m.List(u.Username),
			"stats": m.Stats(u.Username),
		})
	})

	// downloader.get(id) => task
	vm.Set("_downloader_get", func(call otto.FunctionCall) otto.Value {
		task, err := m.Get(u.Username, argID(call))
		if err != nil {
			return raise(err)
		}
		return toJSON(task)
	})

	//Actions on one task
	simple := map[string]func(owner, id string) error{
		"_downloader_pause":       m.Pause,
		"_downloader_resume":      m.Resume,
		"_downloader_stopSeeding": m.StopSeeding,
	}
	for name, action := range simple {
		action := action
		vm.Set(name, func(call otto.FunctionCall) otto.Value {
			if err := action(u.Username, argID(call)); err != nil {
				return raise(err)
			}
			return otto.TrueValue()
		})
	}

	// downloader.remove(id, deleteFiles)
	vm.Set("_downloader_remove", func(call otto.FunctionCall) otto.Value {
		deleteFiles, _ := call.Argument(1).ToBoolean()
		if err := m.Remove(u.Username, argID(call), deleteFiles); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	// downloader.move(id, "top" | "bottom")
	vm.Set("_downloader_move", func(call otto.FunctionCall) otto.Value {
		if err := m.Move(u.Username, argID(call), getOttoStringArg(call, 1)); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	// downloader.setFiles(id, [indexes])
	vm.Set("_downloader_setFiles", func(call otto.FunctionCall) otto.Value {
		var files []int
		if err := argJSON(call, 1, &files); err != nil {
			return raise(err)
		}
		if err := m.SetFiles(u.Username, argID(call), files); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	// downloader.pauseAll(), downloader.resumeAll()
	vm.Set("_downloader_pauseAll", func(call otto.FunctionCall) otto.Value {
		m.PauseAll(u.Username)
		return otto.TrueValue()
	})
	vm.Set("_downloader_resumeAll", func(call otto.FunctionCall) otto.Value {
		m.ResumeAll(u.Username)
		return otto.TrueValue()
	})

	// downloader.clear("completed" | "failed" | "finished") => number removed
	vm.Set("_downloader_clear", func(call otto.FunctionCall) otto.Value {
		which := getOttoStringArg(call, 0)
		if which != "completed" && which != "failed" && which != "finished" {
			return raise(errors.New(`clear() takes "completed", "failed" or "finished"`))
		}
		value, _ := vm.ToValue(m.Clear(u.Username, which))
		return value
	})

	// downloader.settings() => {user, admin, server, serverStats}
	vm.Set("_downloader_settings", func(call otto.FunctionCall) otto.Value {
		out := map[string]interface{}{
			"user":  m.UserSettings(u.Username),
			"admin": u.IsAdmin(),
		}
		if u.IsAdmin() {
			out["server"] = m.ServerSettings()
			out["serverStats"] = m.ServerStats()
		} else {
			//What a user needs to know of the server limits
			s := m.ServerSettings()
			out["limits"] = map[string]interface{}{
				"maxConnections": s.MaxConnections,
				"torrentEnabled": s.TorrentEnabled,
			}
		}
		return toJSON(out)
	})

	// downloader.saveSettings(settings) => saved settings
	vm.Set("_downloader_saveSettings", func(call otto.FunctionCall) otto.Value {
		s := m.UserSettings(u.Username)
		if err := argJSON(call, 0, &s); err != nil {
			return raise(err)
		}
		if folder := strings.TrimSpace(s.Folder); folder != "" && !u.CanWrite(folder) {
			return g.raisePermissionDenied(vm, folder)
		}
		saved, err := m.SetUserSettings(u.Username, s)
		if err != nil {
			return raise(err)
		}
		return toJSON(saved)
	})

	// downloader.saveServerSettings(settings) => saved settings, admins only
	vm.Set("_downloader_saveServerSettings", func(call otto.FunctionCall) otto.Value {
		if !u.IsAdmin() {
			return g.RaiseError(vm, errNamePermission, errors.New("Only administrators can change the server's download limits"))
		}
		s := m.ServerSettings()
		if err := argJSON(call, 0, &s); err != nil {
			return raise(err)
		}
		saved, err := m.SetServerSettings(s)
		if err != nil {
			return raise(err)
		}
		return toJSON(saved)
	})

	vm.Run(`
		var downloader = {};
		downloader._call = function(fn, args){
			var out = fn.apply(null, args);
			return (typeof out == "string") ? JSON.parse(out) : out;
		};
		downloader.add = function(options){ return downloader._call(_downloader_add, [JSON.stringify(options || {})]); };
		downloader.probe = function(options){
			if (typeof options == "string"){ options = {url: options}; }
			return downloader._call(_downloader_probe, [JSON.stringify(options || {})]);
		};
		downloader.list = function(){ return downloader._call(_downloader_list, []); };
		downloader.get = function(id){ return downloader._call(_downloader_get, [id]); };
		downloader.pause = function(id){ return _downloader_pause(id); };
		downloader.resume = function(id){ return _downloader_resume(id); };
		downloader.retry = function(id){ return _downloader_resume(id); };
		downloader.stopSeeding = function(id){ return _downloader_stopSeeding(id); };
		downloader.remove = function(id, deleteFiles){ return _downloader_remove(id, deleteFiles === true); };
		downloader.move = function(id, where){ return _downloader_move(id, where); };
		downloader.setFiles = function(id, files){ return _downloader_setFiles(id, JSON.stringify(files || [])); };
		downloader.pauseAll = function(){ return _downloader_pauseAll(); };
		downloader.resumeAll = function(){ return _downloader_resumeAll(); };
		downloader.clear = function(which){ return _downloader_clear(which || "finished"); };
		downloader.settings = function(){ return downloader._call(_downloader_settings, []); };
		downloader.saveSettings = function(s){ return downloader._call(_downloader_saveSettings, [JSON.stringify(s || {})]); };
		downloader.saveServerSettings = function(s){ return downloader._call(_downloader_saveServerSettings, [JSON.stringify(s || {})]); };
	`)
}
