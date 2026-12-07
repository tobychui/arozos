package agi

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/bodgit/sevenzip"
	"github.com/mholt/archiver/v3"
	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/filesystem/rarfile"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	AGI Zip File View or Extract Library

	This library provide agi API for apps that want to view or extract agi zip files.

	Author: tobychui
*/

func (g *Gateway) ZipLibRegister() {
	err := g.RegisterLib("ziplib", g.injectZipFileLibFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

func (g *Gateway) injectZipFileLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh

	// extractZipFile(sourceVpath, destVpath) => Extract zip file to destination
	vm.Set("_ziplib_extractZipFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Rewrite paths if relative
		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		// Check permissions
		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		// Get real paths
		_, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		err = ziplibUnarchive(&archiver.Zip{}, srcRpath, destFsh, destRpath, ziplibOwner(destFsh, u))
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// createZipFile(sourceVpaths, outputVpath) => Create zip file from array of sources
	vm.Set("_ziplib_createZipFile", func(call otto.FunctionCall) otto.Value {
		sourcesObj, err := call.Argument(0).Export()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Convert sources to string array
		sources, ok := ziplibSourceList(sourcesObj)
		if !ok {
			return g.RaiseError(vm, errNameZipLib, errors.New("invalid source format"))
		}
		for i, src := range sources {
			sources[i] = static.RelativeVpathRewrite(scriptFsh, src, vm, u)
		}

		outputVpath = static.RelativeVpathRewrite(scriptFsh, outputVpath, vm, u)

		// Check permissions
		for _, src := range sources {
			if !u.CanRead(src) {
				panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+src))
			}
		}
		if !u.CanWrite(outputVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+outputVpath))
		}

		// Get real paths
		var sourceRpaths []string
		var sourceFshs []*filesystem.FileSystemHandler
		for _, src := range sources {
			fsh, rpath, err := static.VirtualPathToRealPath(src, u)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			sourceFshs = append(sourceFshs, fsh)
			sourceRpaths = append(sourceRpaths, rpath)
		}

		outputFsh, outputRpath, err := static.VirtualPathToRealPath(outputVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Create zip file
		err = filesystem.ArozZipFile(sourceFshs, sourceRpaths, outputFsh, outputRpath, false)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Set ownership
		u.SetOwnerOfFile(outputFsh, outputVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// createTarFile(sourceVpaths, outputVpath) => Create tar file
	vm.Set("_ziplib_createTarFile", func(call otto.FunctionCall) otto.Value {
		sourcesObj, err := call.Argument(0).Export()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		sources, ok := ziplibSourceList(sourcesObj)
		if !ok {
			return g.RaiseError(vm, errNameZipLib, errors.New("invalid source format"))
		}
		for i, src := range sources {
			sources[i] = static.RelativeVpathRewrite(scriptFsh, src, vm, u)
		}

		outputVpath = static.RelativeVpathRewrite(scriptFsh, outputVpath, vm, u)

		for _, src := range sources {
			if !u.CanRead(src) {
				panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+src))
			}
		}
		if !u.CanWrite(outputVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+outputVpath))
		}

		var sourceRpaths []string
		for _, src := range sources {
			_, rpath, err := static.VirtualPathToRealPath(src, u)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			sourceRpaths = append(sourceRpaths, rpath)
		}

		outputFsh, outputRpath, err := static.VirtualPathToRealPath(outputVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		if err = ziplibCheckSources(sourceRpaths); err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		tar := archiver.Tar{}
		err = tar.Archive(sourceRpaths, outputRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(outputFsh, outputVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// extractTarFile(sourceVpath, destVpath) => Extract tar file
	vm.Set("_ziplib_extractTarFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		_, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		err = ziplibUnarchive(&archiver.Tar{}, srcRpath, destFsh, destRpath, ziplibOwner(destFsh, u))
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// createTarGzFile(sourceVpaths, outputVpath) => Create tar.gz file
	vm.Set("_ziplib_createTarGzFile", func(call otto.FunctionCall) otto.Value {
		sourcesObj, err := call.Argument(0).Export()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		sources, ok := ziplibSourceList(sourcesObj)
		if !ok {
			return g.RaiseError(vm, errNameZipLib, errors.New("invalid source format"))
		}
		for i, src := range sources {
			sources[i] = static.RelativeVpathRewrite(scriptFsh, src, vm, u)
		}

		outputVpath = static.RelativeVpathRewrite(scriptFsh, outputVpath, vm, u)

		for _, src := range sources {
			if !u.CanRead(src) {
				panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+src))
			}
		}
		if !u.CanWrite(outputVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+outputVpath))
		}

		var sourceRpaths []string
		for _, src := range sources {
			_, rpath, err := static.VirtualPathToRealPath(src, u)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			sourceRpaths = append(sourceRpaths, rpath)
		}

		outputFsh, outputRpath, err := static.VirtualPathToRealPath(outputVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		if err = ziplibCheckSources(sourceRpaths); err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		tgz := archiver.NewTarGz()
		err = tgz.Archive(sourceRpaths, outputRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(outputFsh, outputVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// extractTarGzFile(sourceVpath, destVpath) => Extract tar.gz file
	vm.Set("_ziplib_extractTarGzFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		_, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		err = ziplibUnarchive(archiver.NewTarGz(), srcRpath, destFsh, destRpath, ziplibOwner(destFsh, u))
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// createGzFile(sourceVpath, outputVpath) => Create gz file (single file compression)
	vm.Set("_ziplib_createGzFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		outputVpath = static.RelativeVpathRewrite(scriptFsh, outputVpath, vm, u)

		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(outputVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+outputVpath))
		}

		srcFsh, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputFsh, outputRpath, err := static.VirtualPathToRealPath(outputVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Compress using Gz - open source file and create output file
		srcFile, err := srcFsh.FileSystemAbstraction.ReadStream(srcRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer srcFile.Close()

		outFile, err := outputFsh.FileSystemAbstraction.Create(outputRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer outFile.Close()

		gz := archiver.Gz{}
		err = gz.Compress(srcFile, outFile)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(outputFsh, outputVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// extractGzFile(sourceVpath, destVpath) => Extract gz file
	vm.Set("_ziplib_extractGzFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		srcFsh, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Decompress using Gz - open source file and create output file
		srcFile, err := srcFsh.FileSystemAbstraction.ReadStream(srcRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer srcFile.Close()

		outFile, err := destFsh.FileSystemAbstraction.Create(destRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer outFile.Close()

		gz := archiver.Gz{}
		err = gz.Decompress(srcFile, outFile)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(destFsh, destVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// isValidZipFile(vpath) => Check if file is a valid archive (zip, tar, tar.gz, gz, etc.)
	vm.Set("_ziplib_isValidZipFile", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		if !u.CanRead(vpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+vpath))
		}

		_, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Try to detect format using archiver library
		_, err = archiver.ByExtension(rpath)
		if err != nil {
			// Try by header
			f, err := os.Open(rpath)
			if err != nil {
				reply, _ := vm.ToValue(false)
				return reply
			}
			_, err = archiver.ByHeader(f)
			f.Close()
			if err != nil {
				reply, _ := vm.ToValue(false)
				return reply
			}
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// listZipFileContents(vpath) => List contents of zip in json tree structure
	vm.Set("_ziplib_listZipFileContents", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		if !u.CanRead(vpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+vpath))
		}

		_, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Dispatch 7z archives to the dedicated helper
		if strings.EqualFold(filepath.Ext(rpath), ".7z") {
			jsonStr, err := sz7zListContentsJSON(rpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(jsonStr)
			return reply
		}

		if rarfile.Is(rpath) {
			jsonStr, err := rarListContentsJSON(rpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(jsonStr)
			return reply
		}

		r, err := zip.OpenReader(rpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer r.Close()

		// Build tree structure
		type Node struct {
			Name     string           `json:"name"`
			IsDir    bool             `json:"isDir"`
			Size     int64            `json:"size"`
			Children map[string]*Node `json:"children,omitempty"`
		}

		root := &Node{
			Name:     "/",
			IsDir:    true,
			Children: make(map[string]*Node),
		}

		for _, f := range r.File {
			parts := strings.Split(filepath.ToSlash(f.Name), "/")
			current := root

			for i, part := range parts {
				if part == "" {
					continue
				}

				isLast := i == len(parts)-1
				if current.Children == nil {
					current.Children = make(map[string]*Node)
				}

				if _, exists := current.Children[part]; !exists {
					current.Children[part] = &Node{
						Name:  part,
						IsDir: !isLast || f.FileInfo().IsDir(),
					}
					if isLast && !f.FileInfo().IsDir() {
						current.Children[part].Size = int64(f.UncompressedSize64)
					}
				}
				current = current.Children[part]
			}
		}

		jsonData, err := json.Marshal(root)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(string(jsonData))
		return reply
	})

	// listZipFileDir(zipVpath, dirPath) => List contents of specific directory in zip
	vm.Set("_ziplib_listZipFileDir", func(call otto.FunctionCall) otto.Value {
		zipVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		dirPath, err := call.Argument(1).ToString()
		if err != nil {
			// Default to root if not provided
			dirPath = ""
		}

		zipVpath = static.RelativeVpathRewrite(scriptFsh, zipVpath, vm, u)

		if !u.CanRead(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+zipVpath))
		}

		_, zipRpath, err := static.VirtualPathToRealPath(zipVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Dispatch 7z archives to the dedicated helper
		if strings.EqualFold(filepath.Ext(zipRpath), ".7z") {
			filelist, err := szListDir(zipRpath, dirPath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(filelist)
			return reply
		}

		if rarfile.Is(zipRpath) {
			filelist, err := rarListDir(zipRpath, dirPath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(filelist)
			return reply
		}

		// Open zip file
		r, err := zip.OpenReader(zipRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer r.Close()

		// Normalize the directory path
		dirPath = filepath.ToSlash(strings.TrimPrefix(dirPath, "/"))
		if dirPath != "" && !strings.HasSuffix(dirPath, "/") {
			dirPath = dirPath + "/"
		}

		// Check if directory exists and collect immediate children
		var filelist []string
		dirExists := dirPath == "" // root always exists
		seenItems := make(map[string]bool)

		for _, f := range r.File {
			fName := filepath.ToSlash(f.Name)

			// Check if this file is in the target directory
			if dirPath == "" {
				// List root level items
				parts := strings.Split(fName, "/")
				if len(parts) > 0 {
					item := parts[0]
					if item != "" && !seenItems[item] {
						seenItems[item] = true
						// Check if it's a directory
						if len(parts) > 1 || f.FileInfo().IsDir() {
							filelist = append(filelist, item+"/")
						} else {
							filelist = append(filelist, item)
						}
					}
				}
			} else if strings.HasPrefix(fName, dirPath) {
				// Mark directory as existing
				dirExists = true

				// Get the relative path from the directory
				relPath := strings.TrimPrefix(fName, dirPath)
				if relPath != "" {
					parts := strings.Split(relPath, "/")
					if len(parts) > 0 {
						item := parts[0]
						if item != "" && !seenItems[item] {
							seenItems[item] = true
							// Check if it's a directory (has more parts or is a dir entry)
							if len(parts) > 1 || (len(parts) == 1 && strings.HasSuffix(relPath, "/")) {
								filelist = append(filelist, item+"/")
							} else {
								filelist = append(filelist, item)
							}
						}
					}
				}
			}
		}

		// If directory path was specified but doesn't exist, return error
		if dirPath != "" && !dirExists {
			return g.RaiseError(vm, errNameZipLib, errors.New("Directory not found in zip: "+dirPath))
		}

		reply, _ := vm.ToValue(filelist)
		return reply
	})

	// getFileFromZip(zipVpath, filePathInZip) => Extract specific file from zip to tmp:/
	vm.Set("_ziplib_getFileFromZip", func(call otto.FunctionCall) otto.Value {
		zipVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		fileInZip, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		zipVpath = static.RelativeVpathRewrite(scriptFsh, zipVpath, vm, u)

		if !u.CanRead(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+zipVpath))
		}

		_, zipRpath, err := static.VirtualPathToRealPath(zipVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Dispatch 7z archives
		if strings.EqualFold(filepath.Ext(zipRpath), ".7z") {
			r7z, err := sevenzip.OpenReader(zipRpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			defer r7z.Close()

			var target7z *sevenzip.File
			for _, f := range r7z.File {
				if filepath.ToSlash(f.Name) == filepath.ToSlash(fileInZip) {
					target7z = f
					break
				}
			}
			if target7z == nil {
				return g.RaiseError(vm, errNameZipLib, errors.New("File not found in archive: "+fileInZip))
			}

			tmpFsh7z, err := u.GetFileSystemHandlerFromVirtualPath("tmp:/")
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			tmpFilename7z := arozfs.Base(fileInZip)
			tmpVpath7z := "tmp:/" + tmpFilename7z
			tmpRpath7z, err := tmpFsh7z.FileSystemAbstraction.VirtualPathToRealPath(tmpVpath7z, u.Username)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			rc7z, err := target7z.Open()
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			defer rc7z.Close()
			if err = tmpFsh7z.FileSystemAbstraction.WriteStream(tmpRpath7z, rc7z, 0755); err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			u.SetOwnerOfFile(tmpFsh7z, tmpVpath7z)
			reply, _ := vm.ToValue(tmpVpath7z)
			return reply
		}

		// Dispatch RAR archives
		if rarfile.Is(zipRpath) {
			tmpFsh, err := u.GetFileSystemHandlerFromVirtualPath("tmp:/")
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			tmpVpath := "tmp:/" + arozfs.Base(fileInZip)
			tmpRpath, err := tmpFsh.FileSystemAbstraction.VirtualPathToRealPath(tmpVpath, u.Username)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			err = rarReadFile(zipRpath, fileInZip, func(content io.Reader) error {
				if err := tmpFsh.FileSystemAbstraction.WriteStream(tmpRpath, content, 0755); err != nil {
					tmpFsh.FileSystemAbstraction.Remove(tmpRpath)
					return err
				}
				return nil
			})
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			u.SetOwnerOfFile(tmpFsh, tmpVpath)
			reply, _ := vm.ToValue(tmpVpath)
			return reply
		}

		// Open zip file
		r, err := zip.OpenReader(zipRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer r.Close()

		// Find the file in zip
		var targetFile *zip.File
		for _, f := range r.File {
			if filepath.ToSlash(f.Name) == filepath.ToSlash(fileInZip) {
				targetFile = f
				break
			}
		}

		if targetFile == nil {
			return g.RaiseError(vm, errNameZipLib, errors.New("File not found in zip: "+fileInZip))
		}

		// Extract to tmp
		tmpFsh, err := u.GetFileSystemHandlerFromVirtualPath("tmp:/")
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		tmpFilename := arozfs.Base(fileInZip)
		tmpVpath := "tmp:/" + tmpFilename
		tmpRpath, err := tmpFsh.FileSystemAbstraction.VirtualPathToRealPath(tmpVpath, u.Username)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		rc, err := targetFile.Open()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer rc.Close()

		err = tmpFsh.FileSystemAbstraction.WriteStream(tmpRpath, rc, 0755)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(tmpFsh, tmpVpath)

		reply, _ := vm.ToValue(tmpVpath)
		return reply
	})

	// getCompressFileType(vpath) => Detect compression type
	vm.Set("_ziplib_getCompressFileType", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		if !u.CanRead(vpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+vpath))
		}

		_, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Check file extension and magic bytes
		ext := strings.ToLower(filepath.Ext(rpath))
		fileType := "unknown"

		switch ext {
		case ".zip":
			fileType = "zip"
		case ".7z":
			fileType = "7z"
		case ".rar":
			fileType = "rar"
		case ".tar":
			fileType = "tar"
		case ".gz":
			// Check if it's tar.gz
			if strings.HasSuffix(strings.ToLower(rpath), ".tar.gz") || strings.HasSuffix(strings.ToLower(rpath), ".tgz") {
				fileType = "tar.gz"
			} else {
				fileType = "gz"
			}
		case ".tgz":
			fileType = "tar.gz"
		default:
			// Try to detect by magic bytes
			f, err := os.Open(rpath)
			if err == nil {
				defer f.Close()
				magic := make([]byte, 4)
				f.Read(magic)

				// Check magic bytes
				if magic[0] == 0x50 && magic[1] == 0x4B && (magic[2] == 0x03 || magic[2] == 0x05) {
					fileType = "zip"
				} else if magic[0] == 0x37 && magic[1] == 0x7A && magic[2] == 0xBC && magic[3] == 0xAF {
					fileType = "7z"
				} else if rarfile.Is(rpath) {
					fileType = "rar"
				} else if magic[0] == 0x1F && magic[1] == 0x8B {
					fileType = "gz"
				}
			}
		}

		reply, _ := vm.ToValue(fileType)
		return reply
	})

	// extractAnyFile(sourceVpath, destVpath) => Extract based on file type detection
	vm.Set("_ziplib_extractAnyFile", func(call otto.FunctionCall) otto.Value {
		srcVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		_, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// 7z is not handled by the archiver library; dispatch separately
		if strings.EqualFold(filepath.Ext(srcRpath), ".7z") {
			if err = sz7zExtractAll(srcRpath, destFsh, destRpath, ziplibOwner(destFsh, u)); err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(true)
			return reply
		}

		// RAR does not go through the archiver library either. Like zip, it
		// stops at a file that already exists
		if rarfile.Is(srcRpath) {
			err = rarExtract(srcRpath, rarExtraction{
				destFsh:   destFsh,
				destRpath: destRpath,
				written:   ziplibOwner(destFsh, u),
			})
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(true)
			return reply
		}

		// Detect format
		format, err := archiver.ByExtension(srcRpath)
		if err != nil {
			// Try by header
			f, err := os.Open(srcRpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			format, err = archiver.ByHeader(f)
			f.Close()
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
		}

		err = ziplibUnarchive(format, srcRpath, destFsh, destRpath, ziplibOwner(destFsh, u))
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// createAnyZipFile(sourceVpaths, outputVpath, format) => Create archive based on format
	vm.Set("_ziplib_createAnyZipFile", func(call otto.FunctionCall) otto.Value {
		sourcesObj, err := call.Argument(0).Export()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		outputVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		format, err := call.Argument(2).ToString()
		if err != nil {
			// Default to zip
			format = "zip"
		}

		sources, ok := ziplibSourceList(sourcesObj)
		if !ok {
			return g.RaiseError(vm, errNameZipLib, errors.New("invalid source format"))
		}
		for i, src := range sources {
			sources[i] = static.RelativeVpathRewrite(scriptFsh, src, vm, u)
		}

		outputVpath = static.RelativeVpathRewrite(scriptFsh, outputVpath, vm, u)

		for _, src := range sources {
			if !u.CanRead(src) {
				panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+src))
			}
		}
		if !u.CanWrite(outputVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+outputVpath))
		}

		var sourceRpaths []string
		for _, src := range sources {
			_, rpath, err := static.VirtualPathToRealPath(src, u)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			sourceRpaths = append(sourceRpaths, rpath)
		}

		outputFsh, outputRpath, err := static.VirtualPathToRealPath(outputVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		if err = ziplibCheckSources(sourceRpaths); err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Create archive based on format
		switch strings.ToLower(format) {
		case "zip":
			z := &archiver.Zip{}
			err = z.Archive(sourceRpaths, outputRpath)
		case "tar":
			tar := &archiver.Tar{}
			err = tar.Archive(sourceRpaths, outputRpath)
		case "tar.gz", "tgz", "targz":
			tgz := archiver.NewTarGz()
			err = tgz.Archive(sourceRpaths, outputRpath)
		case "gz", "gzip":
			return g.RaiseError(vm, errNameZipLib, errors.New("gz format requires createGzFile for single file compression"))
		default:
			return g.RaiseError(vm, errNameZipLib, errors.New("unsupported format: "+format))
		}
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		u.SetOwnerOfFile(outputFsh, outputVpath)

		reply, _ := vm.ToValue(true)
		return reply
	})

	// extractPartialZip(zipVpath, filePathsInZip, destVpath) => Extract specific files or folders from a zip
	vm.Set("_ziplib_extractPartialZip", func(call otto.FunctionCall) otto.Value {
		zipVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		pathsObj, err := call.Argument(1).Export()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destVpath, err := call.Argument(2).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		zipVpath = static.RelativeVpathRewrite(scriptFsh, zipVpath, vm, u)
		destVpath = static.RelativeVpathRewrite(scriptFsh, destVpath, vm, u)

		targetPaths := szParsePathsArg(pathsObj)
		if targetPaths == nil {
			return g.RaiseError(vm, errNameZipLib, errors.New("invalid paths format"))
		}

		if !u.CanRead(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+zipVpath))
		}
		if !u.CanWrite(destVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+destVpath))
		}

		_, zipRpath, err := static.VirtualPathToRealPath(zipVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		destFsh, destRpath, err := static.VirtualPathToRealPath(destVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Dispatch 7z archives
		if strings.EqualFold(filepath.Ext(zipRpath), ".7z") {
			r7z, err := sevenzip.OpenReader(zipRpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			defer r7z.Close()

			for _, f := range r7z.File {
				outRelPath := szMatchPartialPath(filepath.ToSlash(f.Name), targetPaths)
				if outRelPath == "" {
					continue
				}
				outPath, ok := ziplibEntryPath(destRpath, outRelPath)
				if !ok {
					continue
				}
				if f.FileInfo().IsDir() {
					destFsh.FileSystemAbstraction.MkdirAll(outPath, 0755)
					continue
				}
				destFsh.FileSystemAbstraction.MkdirAll(filepath.Dir(outPath), 0755)
				rc, err := f.Open()
				if err != nil {
					continue
				}
				destFsh.FileSystemAbstraction.WriteStream(outPath, rc, 0755)
				rc.Close()
				vp, err := static.RealpathToVirtualpath(destFsh, outPath, u)
				if err == nil {
					u.SetOwnerOfFile(destFsh, vp)
				}
			}
			reply, _ := vm.ToValue(true)
			return reply
		}

		// Dispatch RAR archives
		if rarfile.Is(zipRpath) {
			err = rarExtract(zipRpath, rarExtraction{
				destFsh:   destFsh,
				destRpath: destRpath,
				overwrite: true,
				outName: func(name string) string {
					return szMatchPartialPath(name, targetPaths)
				},
				written: ziplibOwner(destFsh, u),
			})
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(true)
			return reply
		}

		r, err := zip.OpenReader(zipRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer r.Close()

		for _, f := range r.File {
			outRelPath := szMatchPartialPath(filepath.ToSlash(f.Name), targetPaths)
			if outRelPath == "" {
				continue
			}

			outPath, ok := ziplibEntryPath(destRpath, outRelPath)
			if !ok {
				continue
			}
			if f.FileInfo().IsDir() {
				destFsh.FileSystemAbstraction.MkdirAll(outPath, 0755)
				continue
			}
			destFsh.FileSystemAbstraction.MkdirAll(filepath.Dir(outPath), 0755)

			rc, err := f.Open()
			if err != nil {
				continue
			}
			destFsh.FileSystemAbstraction.WriteStream(outPath, rc, 0755)
			rc.Close()

			vp, err := static.RealpathToVirtualpath(destFsh, outPath, u)
			if err == nil {
				u.SetOwnerOfFile(destFsh, vp)
			}
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// addFileToZip(zipVpath, sourceVpath) => Add a file or folder to an existing zip by rebuilding it
	vm.Set("_ziplib_addFileToZip", func(call otto.FunctionCall) otto.Value {
		zipVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		srcVpath, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		zipVpath = static.RelativeVpathRewrite(scriptFsh, zipVpath, vm, u)
		srcVpath = static.RelativeVpathRewrite(scriptFsh, srcVpath, vm, u)

		if !u.CanRead(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+zipVpath))
		}
		if !u.CanWrite(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Write access denied: "+zipVpath))
		}
		if !u.CanRead(srcVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+srcVpath))
		}

		_, zipRpath, err := static.VirtualPathToRealPath(zipVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		srcFsh, srcRpath, err := static.VirtualPathToRealPath(srcVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Open existing zip for reading
		r, err := zip.OpenReader(zipRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		// Collect new entries from source (file or directory)
		type addEntry struct {
			arcName string
			rpath   string
		}
		var entries []addEntry
		srcBase := arozfs.Base(srcRpath)

		if srcFsh.FileSystemAbstraction.IsDir(srcRpath) {
			srcFsh.FileSystemAbstraction.Walk(srcRpath, func(path string, info os.FileInfo, werr error) error {
				if werr != nil || info.IsDir() {
					return nil
				}
				rel, err := filepath.Rel(filepath.Dir(srcRpath), path)
				if err != nil {
					rel = filepath.Join(srcBase, info.Name())
				}
				entries = append(entries, addEntry{arcName: filepath.ToSlash(rel), rpath: path})
				return nil
			})
		} else {
			entries = append(entries, addEntry{arcName: srcBase, rpath: srcRpath})
		}

		// A path the zip already has is refused, not stored twice
		names := arozfs.ArchiveNames{}
		for _, f := range r.File {
			name := arozfs.CleanArchiveName(f.Name)
			if name == "" {
				continue
			}
			// A zip that already holds a path twice still takes other files
			if f.FileInfo().IsDir() {
				names.AddFolder(name)
			} else {
				names.AddFile(name)
			}
		}
		for _, entry := range entries {
			if err := names.AddFile(entry.arcName); err != nil {
				r.Close()
				return g.RaiseError(vm, errNameZipLib, err)
			}
		}

		// Create temp file in the same directory to allow os.Rename
		tmpFile, err := os.CreateTemp(filepath.Dir(zipRpath), "arozos_zip_*.tmp")
		if err != nil {
			r.Close()
			return g.RaiseError(vm, errNameZipLib, err)
		}
		tmpPath := tmpFile.Name()

		w := zip.NewWriter(tmpFile)

		// Copy all existing entries preserving compression
		for _, f := range r.File {
			if err := w.Copy(f); err != nil {
				w.Close()
				tmpFile.Close()
				r.Close()
				os.Remove(tmpPath)
				return g.RaiseError(vm, errNameZipLib, err)
			}
		}
		r.Close()

		for _, entry := range entries {
			fw, err := w.Create(entry.arcName)
			if err != nil {
				w.Close()
				tmpFile.Close()
				os.Remove(tmpPath)
				return g.RaiseError(vm, errNameZipLib, err)
			}
			rc, err := srcFsh.FileSystemAbstraction.ReadStream(entry.rpath)
			if err != nil {
				w.Close()
				tmpFile.Close()
				os.Remove(tmpPath)
				return g.RaiseError(vm, errNameZipLib, err)
			}
			_, copyErr := io.Copy(fw, rc)
			rc.Close()
			if copyErr != nil {
				w.Close()
				tmpFile.Close()
				os.Remove(tmpPath)
				return g.RaiseError(vm, errNameZipLib, copyErr)
			}
		}

		w.Close()
		tmpFile.Close()

		// Replace original zip with temp file
		if renameErr := os.Rename(tmpPath, zipRpath); renameErr != nil {
			// Fallback to copy+delete if rename fails (cross-device)
			content, readErr := os.ReadFile(tmpPath)
			os.Remove(tmpPath)
			if readErr != nil {
				return g.RaiseError(vm, errNameZipLib, renameErr)
			}
			if writeErr := os.WriteFile(zipRpath, content, 0644); writeErr != nil {
				return g.RaiseError(vm, errNameZipLib, writeErr)
			}
		}

		reply, _ := vm.ToValue(true)
		return reply
	})

	// getZipFileInfo(zipVpath) => Return JSON with file count, dir count, compressed/uncompressed sizes
	vm.Set("_ziplib_getZipFileInfo", func(call otto.FunctionCall) otto.Value {
		zipVpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		zipVpath = static.RelativeVpathRewrite(scriptFsh, zipVpath, vm, u)

		if !u.CanRead(zipVpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Read access denied: "+zipVpath))
		}

		_, zipRpath, err := static.VirtualPathToRealPath(zipVpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		if strings.EqualFold(filepath.Ext(zipRpath), ".7z") {
			jsonStr, err := sz7zGetFileInfo(zipRpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(jsonStr)
			return reply
		}

		if rarfile.Is(zipRpath) {
			jsonStr, err := rarGetFileInfo(zipRpath)
			if err != nil {
				return g.RaiseError(vm, errNameZipLib, err)
			}
			reply, _ := vm.ToValue(jsonStr)
			return reply
		}

		r, err := zip.OpenReader(zipRpath)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}
		defer r.Close()

		type ZipInfo struct {
			FileCount             int   `json:"fileCount"`
			DirCount              int   `json:"dirCount"`
			TotalUncompressedSize int64 `json:"totalUncompressedSize"`
			TotalCompressedSize   int64 `json:"totalCompressedSize"`
		}

		info := ZipInfo{}
		for _, f := range r.File {
			if f.FileInfo().IsDir() {
				info.DirCount++
			} else {
				info.FileCount++
				info.TotalUncompressedSize += int64(f.UncompressedSize64)
				info.TotalCompressedSize += int64(f.CompressedSize64)
			}
		}

		jsonData, err := json.Marshal(info)
		if err != nil {
			return g.RaiseError(vm, errNameZipLib, err)
		}

		reply, _ := vm.ToValue(string(jsonData))
		return reply
	})

	vm.Run(`
		var ziplib = {};

		ziplib.extractZipFile = _ziplib_extractZipFile;
		ziplib.createZipFile = _ziplib_createZipFile;
		ziplib.createTarFile = _ziplib_createTarFile;
		ziplib.extractTarFile = _ziplib_extractTarFile;
		ziplib.createTarGzFile = _ziplib_createTarGzFile;
		ziplib.extractTarGzFile = _ziplib_extractTarGzFile;
		ziplib.createGzFile = _ziplib_createGzFile;
		ziplib.extractGzFile = _ziplib_extractGzFile;

		// Generic functions
		ziplib.isValidZipFile = _ziplib_isValidZipFile; // Check if file is valid archive file (zip, tar, tar.gz, gz)
		ziplib.listZipFileContents = _ziplib_listZipFileContents; // List contents of zip in json tree structure
		ziplib.listZipFileDir = _ziplib_listZipFileDir; // List contents of specific directory in zip
		ziplib.getFileFromZip = _ziplib_getFileFromZip; // Get specific file from zip, stored temporary at tmp:/
		ziplib.getCompressFileType = _ziplib_getCompressFileType;
		ziplib.extractAnyFile = _ziplib_extractAnyFile; // Extract zip, tar, targz, gz, 7z, rar based on file type
		ziplib.createAnyZipFile = _ziplib_createAnyZipFile; // Create zip, tar, targz, gz based on input

		// Zip-specific advanced functions
		ziplib.extractPartialZip = _ziplib_extractPartialZip; // Extract selected files/folders from zip to dest
		ziplib.addFileToZip = _ziplib_addFileToZip;           // Add file or folder to existing zip
		ziplib.getZipFileInfo = _ziplib_getZipFileInfo;       // Get metadata (counts, sizes) about a zip
	`)

	// Extend ziplib with 7z support
	g.inject7zLibFunctions(payload)
}

// ziplibCheckSources fails when two sources would take the same path in an
// archive made by the archiver library, which names entries after each source.
// createZipFile does not need it: filesystem.ArozZipFile checks for itself.
func ziplibCheckSources(sources []string) error {
	if len(sources) < 2 {
		return nil // one source cannot hold a path twice
	}
	names := arozfs.ArchiveNames{}
	for _, source := range sources {
		sourceInfo, err := os.Stat(source)
		if err != nil {
			return err
		}
		err = filepath.Walk(source, func(fpath string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			name, err := archiver.NameInArchive(sourceInfo, source, fpath)
			if err != nil {
				return err
			}
			if info.IsDir() {
				return names.AddFolder(name)
			}
			return names.AddFile(name)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// ziplibSourceList converts the exported sources argument of the ziplib create
// functions into a list of paths. Otto exports a JS array whose items are all
// strings as []string, and an empty or mixed array as []interface{} (non-string
// items are skipped); a single string is one source. ok is false for any other
// value, such as undefined or a number.
func ziplibSourceList(sourcesObj interface{}) (sources []string, ok bool) {
	switch v := sourcesObj.(type) {
	case []string:
		return append([]string{}, v...), true
	case []interface{}:
		sources = []string{}
		for _, s := range v {
			if str, isString := s.(string); isString {
				sources = append(sources, str)
			}
		}
		return sources, true
	case string:
		return []string{v}, true
	}
	return nil, false
}

/*
	Example Usages

	// Extract a zip file to a destination folder
	ziplib.extractZipFile("user:/documents/archive.zip", "user:/documents/extracted/");

	// Create a zip file from multiple sources
	ziplib.createZipFile(["user:/documents/file1.txt", "user:/documents/file2.txt"], "user:/backup.zip");
	ziplib.createZipFile("user:/documents/single_file.txt", "user:/output.zip"); // Single file

	// Create and extract tar archives
	ziplib.createTarFile(["user:/data/folder1", "user:/data/folder2"], "user:/archive.tar");
	ziplib.extractTarFile("user:/downloads/archive.tar", "user:/extracted/");

	// Create and extract tar.gz archives
	ziplib.createTarGzFile(["user:/logs/"], "user:/backup/logs.tar.gz");
	ziplib.extractTarGzFile("user:/downloads/backup.tar.gz", "user:/restore/");

	// Compress and decompress single files with gzip
	ziplib.createGzFile("user:/documents/large_file.txt", "user:/compressed/large_file.txt.gz");
	ziplib.extractGzFile("user:/compressed/data.gz", "user:/decompressed/data");

	// Check if a file is a valid archive (supports zip, tar, tar.gz, gz)
	if (ziplib.isValidZipFile("user:/downloads/file.zip")) {
		console.log("Valid archive file");
	}
	if (ziplib.isValidZipFile("user:/downloads/backup.tar.gz")) {
		console.log("Valid tar.gz archive");
	}

	// List zip contents as JSON tree structure
	var contents = JSON.parse(ziplib.listZipFileContents("user:/archive.zip"));
	console.log(contents); // Returns nested tree structure with files and folders

	// List root contents of zip
	var rootFiles = ziplib.listZipFileDir("user:/archive.zip", "");
	console.log(rootFiles); // Returns ["folder1/", "folder2/", "file.txt"]

	// List contents of specific folder in zip
	var folderContents = ziplib.listZipFileDir("user:/archive.zip", "folder1");
	console.log(folderContents); // Returns ["subfolder/", "file1.txt", "file2.txt"]

	// List contents with path
	var deepContents = ziplib.listZipFileDir("user:/archive.zip", "folder1/subfolder");
	console.log(deepContents); // Returns only immediate children of folder1/subfolder/	// Extract a specific file from zip to tmp:/
	var tmpPath = ziplib.getFileFromZip("user:/archive.zip", "folder1/important.txt");
	console.log("File extracted to: " + tmpPath); // Returns "tmp:/important.txt"

	// Detect compression type
	var type = ziplib.getCompressFileType("user:/unknown_file.archive");
	console.log("Archive type: " + type); // Returns "zip", "tar", "tar.gz", "gz", or "unknown"

	// Extract any supported archive format (auto-detect)
	ziplib.extractAnyFile("user:/downloads/archive.unknown", "user:/extracted/");

	// Create archive with specific format
	ziplib.createAnyZipFile(["user:/data/"], "user:/backup.zip", "zip");
	ziplib.createAnyZipFile(["user:/data/"], "user:/backup.tar", "tar");
	ziplib.createAnyZipFile(["user:/data/"], "user:/backup.tar.gz", "tar.gz");

	// Error handling examples
	try {
		ziplib.extractZipFile("user:/nonexistent.zip", "user:/output/");
	} catch (e) {
		console.log("Error: " + e.message);
	}

	// Working with relative paths (when script is in user:/scripts/)
	ziplib.createZipFile(["../documents/data.txt"], "../backup.zip"); // Relative to script location

	// Batch operations
	var filesToZip = [
		"user:/documents/report.pdf",
		"user:/documents/data.csv",
		"user:/documents/images/"
	];
	ziplib.createZipFile(filesToZip, "user:/archive/batch_backup.zip");
*/
