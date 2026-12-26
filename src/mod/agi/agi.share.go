package agi

import (
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/share/shareEntry"
)

func (g *Gateway) ShareLibRegister() {
	err := g.RegisterLib("share", g.injectShareFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

func (g *Gateway) injectShareFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	//scriptFsh := payload.ScriptFsh
	//scriptPath := payload.ScriptPath
	//w := payload.Writer
	//r := payload.Request
	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameShare, err)
	}

	vm.Set("_share_file", func(call otto.FunctionCall) otto.Value {
		//Get the vpath of file to share
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no file path given to share"))
		}

		//Get the timeout from the 2nd parameter for how long this share will exists
		timeout, err := call.Argument(1).ToInteger()
		if err != nil {
			//Not defined -> Do not expire
			timeout = 0
		}

		//Create a share object for this request
		vpathSourceFsh := u.GetRootFSHFromVpathInUserScope(vpath)
		var shareID *shareEntry.ShareOption
		if timeout > 0 {
			//A share with a lifetime is its own share, so expiring it never
			//removes a share the user created by hand
			expireAt := time.Now().Unix() + timeout
			shareID, err = g.Option.ShareManager.CreateShare(u, vpath, shareEntry.ShareSettings{ExpireAt: &expireAt})
		} else {
			shareID, err = g.Option.ShareManager.CreateNewShare(u, vpathSourceFsh, vpath)
		}
		if err != nil {
			return raise(errors.New("share failed: " + err.Error()))
		}

		r, _ := otto.ToValue(shareID.UUID)
		return r
	})

	vm.Set("_share_removeShare", func(call otto.FunctionCall) otto.Value {
		shareUUID, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no share UUID given"))
		}
		err = g.Option.ShareManager.RemoveShareByUUID(u, shareUUID)
		if err != nil {
			return raise(errors.New("failed to remove share: " + err.Error()))
		}

		return otto.TrueValue()
	})

	vm.Set("_share_getShareUUID", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no file path given"))
		}

		//A file that is not shared has no share UUID: null
		shareObject := g.Option.ShareManager.GetShareObjectFromUserAndVpath(u, vpath)
		if shareObject == nil {
			return otto.NullValue()
		}

		shareUUID := shareObject.UUID
		val, _ := otto.ToValue(shareUUID)
		return val
	})

	vm.Set("_share_checkShareExists", func(call otto.FunctionCall) otto.Value {
		shareUUID, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no share UUID given"))
		}

		//An expired share is gone, even if its entry is only removed at night
		shareObject := g.Option.ShareManager.GetActiveShare(shareUUID)
		r, _ := otto.ToValue(shareObject != nil)
		return r
	})

	vm.Set("_share_checkSharePermission", func(call otto.FunctionCall) otto.Value {
		shareUUID, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no share UUID given"))
		}

		//A share that does not exist or has expired has no permission: null
		shareObject := g.Option.ShareManager.GetActiveShare(shareUUID)
		if shareObject == nil {
			return otto.NullValue()
		}
		r, _ := otto.ToValue(shareObject.Permission)
		return r
	})

	vm.Set("_share_fileIsShared", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return raise(errors.New("no file path given"))
		}

		isShared := g.Option.ShareManager.FileIsShared(u, vpath)
		r, _ := otto.ToValue(isShared)
		return r
	})

	//Wrap all the native code function into an imagelib class
	vm.Run(`
		var share = {};
		share.shareFile = _share_file;
		share.removeShare = _share_removeShare;
		share.checkShareExists = _share_checkShareExists;
		share.fileIsShared = _share_fileIsShared;
		share.getFileShareUUID = _share_getShareUUID;
		share.checkSharePermission = _share_checkSharePermission;
	`)
}
