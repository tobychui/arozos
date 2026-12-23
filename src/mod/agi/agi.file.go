package agi

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/robertkrimen/otto"

	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/filesystem/fssort"
	"imuslab.com/arozos/mod/filesystem/hidden"
	"imuslab.com/arozos/mod/info/logger"
	user "imuslab.com/arozos/mod/user"
)

/*
	AJGI File Processing Library

	This is a library for handling image related functionalities in agi scripts.

	By Alanyueng 2020 <- This person write shitty code that need me to tidy up (by tobychui)
	Complete rewrite by tobychui in Sept 2020
*/

func (g *Gateway) FileLibRegister() {
	err := g.RegisterLib("filelib", g.injectFileLibFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// writeUserFile writes content to a file for u, replacing it if it exists, and
// keeps the user's storage quota up to date
func writeUserFile(u *user.User, fsh *filesystem.FileSystemHandler, vpath string, rpath string, content []byte) error {
	countsToQuota := fsh.Hierarchy == "user" && u.StorageQuota != nil
	if countsToQuota && !u.StorageQuota.HaveSpace(int64(len(content))) {
		return errors.New("storage quota full")
	}

	//Release the space of the file being replaced
	if fsh.FileSystemAbstraction.FileExists(rpath) && u.IsOwnerOfFile(fsh, vpath) {
		u.RemoveOwnershipFromFile(fsh, vpath)
	}

	if err := fsh.FileSystemAbstraction.WriteFile(rpath, content, 0755); err != nil {
		return err
	}

	u.SetOwnerOfFile(fsh, vpath)
	return nil
}

// decodeBinaryContent decodes the content of writeBinaryFile: hex (default) or
// base64, which may carry a data URL prefix ("data:image/png;base64,...")
func decodeBinaryContent(content string, encoding string) ([]byte, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "hex":
		data, err := hex.DecodeString(content)
		if err != nil {
			return nil, errors.New("content is not valid hex: " + err.Error())
		}
		return data, nil
	case "base64":
		content = strings.TrimSpace(content)
		if strings.HasPrefix(content, "data:") {
			comma := strings.Index(content, ",")
			if comma < 0 {
				return nil, errors.New("content is not valid base64: data URL without a comma")
			}
			content = content[comma+1:]
		}
		data, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return nil, errors.New("content is not valid base64: " + err.Error())
		}
		return data, nil
	default:
		return nil, errors.New("unsupported encoding " + encoding + " (use hex or base64)")
	}
}

// encodeBinaryContent encodes the content readBinaryFile returns: hex (default) or base64
func encodeBinaryContent(content []byte, encoding string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "hex":
		return hex.EncodeToString(content), nil
	case "base64":
		return base64.StdEncoding.EncodeToString(content), nil
	default:
		return "", errors.New("unsupported encoding " + encoding + " (use hex or base64)")
	}
}

func (g *Gateway) injectFileLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh
	//scriptPath := payload.ScriptPath
	//w := payload.Writer
	//r := payload.Request

	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameFileLib, err)
	}

	//resolve rewrites a script argument into a full virtual path, checks the
	//user may read (or write) it and translates it to a real path
	resolve := func(call otto.FunctionCall, index int, needWrite bool) (string, *filesystem.FileSystemHandler, string) {
		vpath, err := call.Argument(index).ToString()
		if err != nil {
			raise(err)
		}

		//Rewrite the vpath if it is relative
		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		//Check for permission
		if needWrite {
			if !u.CanWrite(vpath) {
				g.raisePermissionDenied(vm, vpath)
			}
		} else if !u.CanRead(vpath) {
			g.raisePermissionDenied(vm, vpath)
		}

		//Translate the virtual path to realpath
		fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			raise(err)
		}
		return vpath, fsh, rpath
	}

	//user sort mode of a folder, "default" when not set or not supported
	sortModeOf := func(call otto.FunctionCall, index int, vfolder string) string {
		userSortMode := getOttoStringArg(call, index)
		if userSortMode == "" || userSortMode == "undefined" {
			userSortMode = "default"
		}

		if userSortMode == "user" {
			//Use user sorting mode.
			userSortMode = "default"
			sortPrefKey := u.Username + "/" + arozfs.Clean(vfolder)
			if g.Option.UserHandler != nil && g.Option.UserHandler.GetDatabase().KeyExists("fs-sortpref", sortPrefKey) {
				g.Option.UserHandler.GetDatabase().Read("fs-sortpref", sortPrefKey, &userSortMode)
			}
		}

		if !fssort.SortModeIsSupported(userSortMode) {
			logger.PrintAndLog("Agi", "[AGI] Sort mode: "+userSortMode+" not supported. Using default", nil)
			userSortMode = "default"
		}
		return userSortMode
	}

	//listFound answers with the files a pattern matched, sorted and without
	//hidden files, as virtual paths
	listFound := func(fsh *filesystem.FileSystemHandler, suitableFiles []string, sortMode string) otto.Value {
		fileList := []string{}
		fis := []fs.FileInfo{}
		for _, thisFile := range suitableFiles {
			fi, err := fsh.FileSystemAbstraction.Stat(thisFile)
			if err == nil {
				fileList = append(fileList, thisFile)
				fis = append(fis, fi)
			}
		}

		//Sort the files
		newFilelist := fssort.SortFileList(fileList, fis, sortMode)

		//Return the results in virtual paths
		results := []string{}
		for _, file := range newFilelist {
			isHidden, _ := hidden.IsHidden(file, true)
			if isHidden {
				//Hidden file. Skip this
				continue
			}
			thisVpath, err := static.RealpathToVirtualpath(fsh, file, u)
			if err != nil {
				continue
			}
			results = append(results, thisVpath)
		}
		reply, _ := vm.ToValue(results)
		return reply
	}

	//globFiles lists the files matching a pattern in one folder
	globFiles := func(fsh *filesystem.FileSystemHandler, rrootPath string, pattern string, sortMode string) otto.Value {
		suitableFiles, err := fsh.FileSystemAbstraction.Glob(filepath.Join(rrootPath, pattern))
		if err != nil {
			return raise(err)
		}
		return listFound(fsh, suitableFiles, sortMode)
	}

	//writeFile(virtualFilepath, content) => true, throws on failure
	vm.Set("_filelib_writeFile", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, true)
		content, err := call.Argument(1).ToString()
		if err != nil {
			return raise(err)
		}

		if err := writeUserFile(u, fsh, vpath, rpath, []byte(content)); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//deleteFile(virtualFilepath) => true, throws if the file does not exist
	vm.Set("_filelib_deleteFile", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, true)
		if !fsh.FileSystemAbstraction.FileExists(rpath) {
			return raise(errors.New("File not exists: " + vpath))
		}

		//Release the space this file takes in the user's quota
		isOwner := u.IsOwnerOfFile(fsh, vpath)
		if isOwner {
			u.RemoveOwnershipFromFile(fsh, vpath)
		}

		//Remove the file
		if err := fsh.FileSystemAbstraction.Remove(rpath); err != nil {
			if isOwner {
				u.SetOwnerOfFile(fsh, vpath)
			}
			return raise(err)
		}
		return otto.TrueValue()
	})

	//readFile(virtualFilepath) => return content in string
	vm.Set("_filelib_readFile", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		content, err := fsh.FileSystemAbstraction.ReadFile(rpath)
		if err != nil {
			return raise(err)
		}
		reply, _ := vm.ToValue(string(content))
		return reply
	})

	//Usage
	//filelib.walk("user:/") => list everything recursively
	//filelib.walk("user:/", "folder") => list all folder recursively
	//filelib.walk("user:/", "file") => list all files recursively
	vm.Set("_filelib_walk", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		mode := getOttoStringArg(call, 1)

		results := []string{}
		err := fsh.FileSystemAbstraction.Walk(rpath, func(path string, info os.FileInfo, err error) error {
			if err != nil {
				if path == rpath {
					//The folder to walk cannot be read
					return err
				}
				//Ignore this error file and continue
				return nil
			}
			thisVpath, err := static.RealpathToVirtualpath(fsh, path, u)
			if err != nil {
				return nil
			}
			if mode == "file" {
				if !info.IsDir() {
					results = append(results, thisVpath)
				}
			} else if mode == "folder" {
				if info.IsDir() {
					results = append(results, thisVpath)
				}
			} else {
				results = append(results, thisVpath)
			}

			return nil
		})
		if err != nil {
			return raise(err)
		}

		reply, _ := vm.ToValue(results)
		return reply
	})

	//Glob
	//glob("user:/Desktop/*.mp3") => return fileList in array
	//glob("/") => return a list of root directories
	//glob("user:/Desktop/*", "mostRecent") => return fileList in mostRecent sorting mode
	//glob("user:/Desktop/*", "user") => return fileList in array in user prefered sorting method
	vm.Set("_filelib_glob", func(call otto.FunctionCall) otto.Value {
		regex, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		//Handle when regex = "." or "./" (listroot)
		if filepath.ToSlash(filepath.Clean(regex)) == "/" || filepath.Clean(regex) == "." {
			//List Root
			rootDirs := []string{}
			fileHandlers := u.GetAllFileSystemHandler()
			for _, fsh := range fileHandlers {
				if fsh.Hierarchy != "backup" {
					rootDirs = append(rootDirs, fsh.UUID+":/")
				}
			}

			reply, _ := vm.ToValue(rootDirs)
			return reply
		}

		//Check for permission
		if !u.CanRead(regex) {
			return g.raisePermissionDenied(vm, regex)
		}
		//This function can only handle wildcard in filename but not in dir name
		vrootPath := filepath.Dir(regex)
		regexFilename := filepath.Base(regex)
		userSortMode := sortModeOf(call, 1, vrootPath)

		//Translate the virtual path to realpath
		fsh, rrootPath, err := static.VirtualPathToRealPath(vrootPath, u)
		if err != nil {
			return raise(err)
		}
		return globFiles(fsh, rrootPath, regexFilename, userSortMode)
	})

	//Advance Glob using file system special Glob, cannot use to scan root dirs
	//aglob("user:/Music/*/*.mp3") => wildcards in folder names
	//aglob("user:/Music/**/*.mp3") => in Music and every folder below it
	vm.Set("_filelib_aglob", func(call otto.FunctionCall) otto.Value {
		regex, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		if regex != "/" && !u.CanRead(regex) {
			return g.raisePermissionDenied(vm, regex)
		}

		if vbase, pattern, ok := filesystem.SplitGlobstar(regex); ok {
			if !u.CanRead(vbase) {
				return g.raisePermissionDenied(vm, vbase)
			}
			fsh, err := u.GetFileSystemHandlerFromVirtualPath(vbase)
			if err != nil {
				return raise(err)
			}
			rbase, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(vbase, u.Username)
			if err != nil {
				return raise(err)
			}

			//The folders to search: one, unless there are wildcards before the **
			folders := []string{rbase}
			if strings.ContainsAny(vbase, "*?[") && !fsh.FileSystemAbstraction.IsDir(rbase) {
				folders, err = fsh.FileSystemAbstraction.Glob(rbase)
				if err != nil {
					return raise(err)
				}
			}
			found := []string{}
			for _, folder := range folders {
				if !fsh.FileSystemAbstraction.IsDir(folder) {
					continue
				}
				files, err := filesystem.GlobBelow(g.scriptContext(vm), fsh.FileSystemAbstraction, folder, pattern)
				if err != nil {
					return raise(err)
				}
				found = append(found, files...)
			}
			return listFound(fsh, found, sortModeOf(call, 1, vbase))
		}

		//Without ** the drive does it, with wildcards in folder names as well
		vrootPath := filepath.Dir(regex)
		regexFilename := filepath.Base(regex)
		userSortMode := sortModeOf(call, 1, vrootPath)

		//Translate the virtual path to realpath
		fsh, err := u.GetFileSystemHandlerFromVirtualPath(vrootPath)
		if err != nil {
			return raise(err)
		}
		rrootPath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(vrootPath, u.Username)
		if err != nil {
			return raise(err)
		}
		return globFiles(fsh, rrootPath, regexFilename, userSortMode)
	})

	vm.Set("_filelib_readdir", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, false)
		userSortMode := sortModeOf(call, 1, vpath)
		showHidden, _ := call.Argument(2).ToBoolean()

		dirEntry, err := fsh.FileSystemAbstraction.ReadDir(rpath)
		if err != nil {
			return raise(err)
		}

		type fileInfo struct {
			Filename string
			Filepath string
			Ext      string
			Filesize int64
			Modtime  int64
			IsDir    bool
		}

		//Sort the dirEntry by file info, a bit slow :(
		if userSortMode != "default" {
			//Prepare the data structure for sorting
			dirEntry = fssort.SortDirEntryList(dirEntry, userSortMode)
		}

		results := []fileInfo{}
		for _, de := range dirEntry {
			isHidden, _ := hidden.IsHidden(de.Name(), false)
			if isHidden && !showHidden {
				continue
			}
			fstat, err := de.Info()
			if err != nil {
				//Removed while listing
				continue
			}
			vpath, _ := static.RealpathToVirtualpath(fsh, filepath.ToSlash(filepath.Join(rpath, de.Name())), u)

			thisInfo := fileInfo{
				Filename: de.Name(),
				Filepath: vpath,
				Ext:      filepath.Ext(de.Name()),
				Filesize: fstat.Size(),
				Modtime:  fstat.ModTime().Unix(),
				IsDir:    de.IsDir(),
			}

			results = append(results, thisInfo)
		}

		js, _ := json.Marshal(results)
		r, _ := vm.ToValue(string(js))
		return r
	})

	//filesize("user:/Desktop/test.txt")
	vm.Set("_filelib_filesize", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		info, err := fsh.FileSystemAbstraction.Stat(rpath)
		if err != nil {
			return raise(err)
		}
		reply, _ := vm.ToValue(info.Size())
		return reply
	})

	//fileExists("user:/Desktop/test.txt") => return true / false
	vm.Set("_filelib_fileExists", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		//Rewrite the vpath if it is relative
		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		//Check for permission
		if !u.CanRead(vpath) {
			return g.raisePermissionDenied(vm, vpath)
		}

		//A path on a drive that is not there is a file that does not exist
		fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return otto.FalseValue()
		}

		if fsh.FileSystemAbstraction.FileExists(rpath) {
			return otto.TrueValue()
		}
		return otto.FalseValue()
	})

	//isDir("user:/Desktop") => true, false for a file or a path that does not exist
	vm.Set("_filelib_isDir", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		if _, err := fsh.FileSystemAbstraction.Stat(rpath); err != nil {
			if os.IsNotExist(err) {
				return otto.FalseValue()
			}
			return raise(err)
		}

		if fsh.FileSystemAbstraction.IsDir(rpath) {
			return otto.TrueValue()
		}
		return otto.FalseValue()
	})

	//Make directory command
	vm.Set("_filelib_mkdir", func(call otto.FunctionCall) otto.Value {
		_, fsh, rdir := resolve(call, 0, true)

		//Create the directory at rdir location
		if err := fsh.FileSystemAbstraction.MkdirAll(rdir, 0755); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//Get MD5 of the given filepath
	vm.Set("_filelib_md5", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		md5Sum, err := hashFile(fsh.FileSystemAbstraction, rpath, "md5")
		if err != nil {
			return raise(err)
		}
		result, _ := vm.ToValue(md5Sum)
		return result
	})

	//sha256(vpath) => hex SHA-256 of the file
	vm.Set("_filelib_sha256", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		sum, err := hashFile(fsh.FileSystemAbstraction, rpath, "sha256")
		if err != nil {
			return raise(err)
		}
		result, _ := vm.ToValue(sum)
		return result
	})

	//Get the root name of the given virtual path root
	vm.Set("_filelib_rname", func(call otto.FunctionCall) otto.Value {
		//Get virtual path from the function input
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		//Rewrite the vpath if it is relative
		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		//Get fs handler from the vpath
		fsHandler, err := u.GetFileSystemHandlerFromVirtualPath(vpath)
		if err != nil {
			return raise(err)
		}

		//Return the name of the fsHandler
		name, _ := vm.ToValue(fsHandler.Name)
		return name
	})

	vm.Set("_filelib_mtime", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		parseToUnix, err := call.Argument(1).ToBoolean()
		if err != nil {
			parseToUnix = false
		}

		info, err := fsh.FileSystemAbstraction.Stat(rpath)
		if err != nil {
			return raise(err)
		}

		modTime := info.ModTime()
		if parseToUnix {
			result, _ := otto.ToValue(modTime.Unix())
			return result
		}
		result, _ := otto.ToValue(modTime.Format("2006-01-02 15:04:05"))
		return result
	})

	//Binary files, encoded as hex (default) or base64 for the script

	//writeBinaryFile(vpath, content, encoding) => true, throws on failure
	vm.Set("_filelib_writeBinaryFile", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, true)
		content, err := call.Argument(1).ToString()
		if err != nil {
			return raise(err)
		}

		data, err := decodeBinaryContent(content, getOttoStringArg(call, 2))
		if err != nil {
			return raise(err)
		}

		if err := writeUserFile(u, fsh, vpath, rpath, data); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//readBinaryFile(vpath, encoding) => file content as hex or base64 string.
	//The whole file is loaded into memory, small files only
	vm.Set("_filelib_readBinaryFile", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, false)
		if !fsh.FileSystemAbstraction.FileExists(rpath) {
			return raise(errors.New("File not exists: " + vpath))
		}

		content, err := fsh.FileSystemAbstraction.ReadFile(rpath)
		if err != nil {
			return raise(err)
		}

		encoded, err := encodeBinaryContent(content, getOttoStringArg(call, 1))
		if err != nil {
			return raise(err)
		}
		val, _ := vm.ToValue(encoded)
		return val
	})

	//copy(src, dest, overwrite) => true. Copies a file or a folder with
	//everything in it to dest, the full path of the copy
	vm.Set("_filelib_copy", func(call otto.FunctionCall) otto.Value {
		_, srcFsh, rsrc := resolve(call, 0, false)
		_, destFsh, rdest := resolve(call, 1, true)
		overwrite, _ := call.Argument(2).ToBoolean()
		if err := copyPath(u, srcFsh, rsrc, destFsh, rdest, overwrite); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//rename(src, dest, overwrite) => true. Moves a file or folder to dest, the
	//full path it gets, on the same drive or onto another one
	vm.Set("_filelib_rename", func(call otto.FunctionCall) otto.Value {
		vsrc, srcFsh, rsrc := resolve(call, 0, true)
		_, destFsh, rdest := resolve(call, 1, true)
		if isDriveRoot(vsrc) {
			return raise(errors.New("cannot move the root of a drive: " + vsrc))
		}
		overwrite, _ := call.Argument(2).ToBoolean()
		if err := movePath(u, srcFsh, rsrc, destFsh, rdest, overwrite); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//readRange(vpath, offset, length, encoding) => part of a file as text
	//(default), hex or base64. A negative offset counts from the end and a
	//missing or negative length reads to the end
	vm.Set("_filelib_readRange", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, false)
		offset := int64(0)
		if arg := call.Argument(1); arg.IsDefined() && !arg.IsNull() {
			n, err := arg.ToInteger()
			if err != nil {
				return raise(err)
			}
			offset = n
		}
		length := int64(-1)
		if arg := call.Argument(2); arg.IsDefined() && !arg.IsNull() {
			n, err := arg.ToInteger()
			if err != nil {
				return raise(err)
			}
			length = n
		}

		data, err := readRange(fsh.FileSystemAbstraction, rpath, offset, length)
		if err != nil {
			return raise(err)
		}
		encoding := strings.ToLower(strings.TrimSpace(getOttoStringArg(call, 3)))
		if encoding == "" || encoding == "text" {
			val, _ := vm.ToValue(string(data))
			return val
		}
		encoded, err := encodeBinaryContent(data, encoding)
		if err != nil {
			return raise(err)
		}
		val, _ := vm.ToValue(encoded)
		return val
	})

	//appendFile(vpath, content, encoding) => true. Adds text (default), or hex
	//or base64 encoded bytes, to the end of a file, creating it when needed
	vm.Set("_filelib_appendFile", func(call otto.FunctionCall) otto.Value {
		vpath, fsh, rpath := resolve(call, 0, true)
		content, err := call.Argument(1).ToString()
		if err != nil {
			return raise(err)
		}
		data := []byte(content)
		encoding := strings.ToLower(strings.TrimSpace(getOttoStringArg(call, 2)))
		if encoding != "" && encoding != "text" {
			data, err = decodeBinaryContent(content, encoding)
			if err != nil {
				return raise(err)
			}
		}
		if fsh.FileSystemAbstraction.IsDir(rpath) {
			return raise(errors.New("is a folder: " + vpath))
		}

		counts := quotaCounts(u, fsh)
		if counts && !u.StorageQuota.HaveSpace(int64(len(data))) {
			return raise(errors.New("storage quota full"))
		}
		if err := appendToFile(fsh.FileSystemAbstraction, rpath, data); err != nil {
			return raise(err)
		}
		if counts {
			u.StorageQuota.AllocateSpace(int64(len(data)))
		}
		return otto.TrueValue()
	})

	//setMtime(vpath, unixSeconds) => true. Sets the modification time of a
	//file or folder, which must exist
	vm.Set("_filelib_setMtime", func(call otto.FunctionCall) otto.Value {
		_, fsh, rpath := resolve(call, 0, true)
		seconds, err := call.Argument(1).ToFloat()
		if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
			return raise(errors.New("the time must be a number of seconds since 1970"))
		}
		if _, err := fsh.FileSystemAbstraction.Stat(rpath); err != nil {
			return raise(err)
		}
		whole := math.Floor(seconds)
		t := time.Unix(int64(whole), int64((seconds-whole)*1e9))
		if err := fsh.FileSystemAbstraction.Chtimes(rpath, t, t); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//Wrap all the native code function into an imagelib class
	vm.Run(`
		var filelib = {};
		filelib.writeFile = _filelib_writeFile;
		filelib.readFile = _filelib_readFile;
		filelib.deleteFile = _filelib_deleteFile;
		filelib.walk = _filelib_walk;
		filelib.glob = _filelib_glob;
		filelib.aglob = _filelib_aglob;
		filelib.filesize = _filelib_filesize;
		filelib.fileExists = _filelib_fileExists;
		filelib.isDir = _filelib_isDir;
		filelib.md5 = _filelib_md5;
		filelib.mkdir = _filelib_mkdir;
		filelib.mtime = _filelib_mtime;
		filelib.rootName = _filelib_rname;
		filelib.readBinaryFile = _filelib_readBinaryFile;
		filelib.writeBinaryFile = _filelib_writeBinaryFile;
		filelib.sha256 = _filelib_sha256;
		filelib.copy = _filelib_copy;
		filelib.rename = _filelib_rename;
		filelib.readRange = _filelib_readRange;
		filelib.appendFile = _filelib_appendFile;
		filelib.setMtime = _filelib_setMtime;

		filelib.readdir = function(path, sortmode, showHidden){
			var s = _filelib_readdir(path, sortmode, showHidden === true);
			return JSON.parse(s);
		};
	`)
}
