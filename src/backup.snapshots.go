package main

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/pack"
	prout "imuslab.com/arozos/mod/prouter"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	backup.snapshots.go

	Endpoints of versioned backups: browsing, searching and comparing
	snapshots, pins and removals, restores and downloads, the keys of
	encrypted backups, the versions of one file for the File Manager, and
	looking at a backup folder before adding it as a job.

	A user reaches the snapshots of their own jobs, an administrator those
	of every job. A restore writes into a folder as the user who asked,
	never as the job's owner.
*/

// maxSnapshotResults caps searches and comparisons.
const maxSnapshotResults = 2000

func backupSnapshotRoutes(router *prout.RouterDef) {
	router.HandleFunc("/system/backup/snapshots/list", handleSnapshotList)
	router.HandleFunc("/system/backup/snapshots/tree", handleSnapshotTree)
	router.HandleFunc("/system/backup/snapshots/search", handleSnapshotSearch)
	router.HandleFunc("/system/backup/snapshots/diff", handleSnapshotDiff)
	router.HandleFunc("/system/backup/snapshots/versions", handleSnapshotVersions)
	router.HandleFunc("/system/backup/snapshots/download", handleSnapshotDownload)
	router.HandleFunc("/system/backup/snapshots/pin", handleSnapshotChange)
	router.HandleFunc("/system/backup/snapshots/unpin", handleSnapshotChange)
	router.HandleFunc("/system/backup/snapshots/forget", handleSnapshotChange)
	router.HandleFunc("/system/backup/snapshots/unforget", handleSnapshotChange)
	router.HandleFunc("/system/backup/snapshots/restore", handleSnapshotRestore)
	router.HandleFunc("/system/backup/fileversions", handleBackupFileVersions)
	router.HandleFunc("/system/backup/keys/passphrase", handleBackupKeys)
	router.HandleFunc("/system/backup/keys/set", handleBackupKeys)
	router.HandleFunc("/system/backup/keys/kit", handleBackupKeys)
	router.HandleFunc("/system/backup/import/inspect", handleBackupInspect)
}

// snapshotRepo opens the repository of the job named by the "job"
// parameter, when the user may see it. Call release when done.
func snapshotRepo(w http.ResponseWriter, r *http.Request, change bool) (*user.User, backupmgr.JobView, *repo.Repository, func(), bool) {
	userinfo, ok := backupUser(w, r, change)
	if !ok {
		return nil, backupmgr.JobView{}, nil, nil, false
	}
	id := r.FormValue("job")
	v, found := backupJobFor(userinfo, id)
	if !found {
		backupError(w, backupmgr.ErrNoJob)
		return nil, v, nil, nil, false
	}
	if v.Kind != backupmgr.KindVersioned {
		utils.SendErrorResponse(w, "This backup keeps no snapshots")
		return nil, v, nil, nil, false
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	rp, release, err := backupManager.Repository(ctx, id)
	if err != nil {
		backupError(w, err)
		return nil, v, nil, nil, false
	}
	return userinfo, v, rp, release, true
}

// snapshotOf finds the snapshot named by a parameter.
func snapshotOf(w http.ResponseWriter, r *http.Request, rp *repo.Repository, param string) (*repo.Snapshot, bool) {
	ref := r.FormValue(param)
	if ref == "" {
		ref = "latest"
	}
	s, err := rp.FindSnapshot(r.Context(), ref)
	if err != nil {
		switch {
		case errors.Is(err, repo.ErrNoSnapshot):
			utils.SendErrorResponse(w, "This snapshot no longer exists")
		case errors.Is(err, repo.ErrAmbiguous):
			utils.SendErrorResponse(w, "Give the whole snapshot id")
		default:
			utils.SendErrorResponse(w, err.Error())
		}
		return nil, false
	}
	return s, true
}

// snapshotView is a snapshot for the web app.
type snapshotView struct {
	ID       string     `json:"id"`
	Time     time.Time  `json:"time"`
	Label    string     `json:"label"`
	Source   string     `json:"source"`
	Host     string     `json:"host"`
	Pinned   bool       `json:"pinned"`
	Reason   string     `json:"reason,omitempty"` // why it is pinned
	Suspect  bool       `json:"suspect"`
	Findings []string   `json:"findings,omitempty"`
	Removed  bool       `json:"removed"`
	Stats    repo.Stats `json:"stats"`
}

func viewSnapshot(s *repo.Snapshot) snapshotView {
	return snapshotView{
		ID: s.ID.String(), Time: s.Time, Label: s.Label, Source: s.Source, Host: s.Host,
		Pinned: s.Pinned, Suspect: s.Suspect, Findings: s.Findings, Removed: s.Removed != "", Stats: s.Stats,
	}
}

// nodeView is a file or folder of a snapshot.
type nodeView struct {
	Name    string    `json:"name"`
	Path    string    `json:"path"`
	Type    string    `json:"type"`
	Size    int64     `json:"size"`
	ModTime time.Time `json:"mtime"`
}

func viewNode(p string, n *repo.Node) nodeView {
	return nodeView{Name: n.Name, Path: p, Type: n.Type, Size: n.Size, ModTime: n.ModTime}
}

// handleSnapshotList lists a job's snapshots, newest first; with
// removed=true also those removed in the last days.
func handleSnapshotList(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	ctx := r.Context()
	snaps, err := rp.Snapshots(ctx)
	if err != nil {
		backupError(w, err)
		return
	}
	if r.FormValue("removed") == "true" {
		removed, err := rp.RemovedSnapshots(ctx)
		if err != nil {
			backupError(w, err)
			return
		}
		snaps = append(snaps, removed...)
	}
	out := make([]snapshotView, 0, len(snaps))
	for i := len(snaps) - 1; i >= 0; i-- {
		v := viewSnapshot(snaps[i])
		if v.Pinned {
			if p, err := rp.PinInfo(ctx, snaps[i].ID); err == nil {
				v.Reason = p.Reason
			}
		}
		out = append(out, v)
	}
	// Removed ones sort in by time.
	sortSnapshotViews(out)
	sendBackupJSON(w, map[string]interface{}{"snapshots": out, "encrypted": rp.Encrypted()})
}

func sortSnapshotViews(list []snapshotView) {
	for i := 1; i < len(list); i++ {
		for j := i; j > 0 && list[j].Time.After(list[j-1].Time); j-- {
			list[j], list[j-1] = list[j-1], list[j]
		}
	}
}

// handleSnapshotTree lists one folder of a snapshot.
func handleSnapshotTree(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	s, ok := snapshotOf(w, r, rp, "snapshot")
	if !ok {
		return
	}
	dir, err := repo.CleanPath(r.FormValue("path"))
	if err != nil {
		utils.SendErrorResponse(w, "Not a path in a snapshot")
		return
	}
	nodes, err := rp.ReadDir(r.Context(), s, dir)
	if err != nil {
		if errors.Is(err, repo.ErrNotFound) {
			utils.SendErrorResponse(w, "This folder is not in the snapshot")
			return
		}
		backupError(w, err)
		return
	}
	out := make([]nodeView, 0, len(nodes))
	for i := range nodes {
		if nodes[i].Type == repo.TypeSymlink {
			continue
		}
		out = append(out, viewNode(path.Join(dir, nodes[i].Name), &nodes[i]))
	}
	sendBackupJSON(w, map[string]interface{}{"snapshot": viewSnapshot(s), "path": dir, "nodes": out})
}

// handleSnapshotSearch finds files by name in every snapshot of a job, or
// in one with snapshot=<id>. A query with * or ? is a wildcard pattern;
// anything else matches names that contain it. Case is ignored.
func handleSnapshotSearch(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	q := strings.ToLower(strings.TrimSpace(r.FormValue("q")))
	if q == "" || len(q) > 200 {
		utils.SendErrorResponse(w, "Type part of a file name")
		return
	}
	match := func(name string) bool { return strings.Contains(strings.ToLower(name), q) }
	if strings.ContainsAny(q, "*?[") {
		if _, err := path.Match(q, ""); err != nil {
			utils.SendErrorResponse(w, "This search pattern is not valid")
			return
		}
		match = func(name string) bool {
			ok, _ := path.Match(q, strings.ToLower(name))
			return ok
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	var snaps []*repo.Snapshot
	if r.FormValue("snapshot") != "" {
		s, ok := snapshotOf(w, r, rp, "snapshot")
		if !ok {
			return
		}
		snaps = []*repo.Snapshot{s}
	} else {
		var err error
		if snaps, err = rp.Snapshots(ctx); err != nil {
			backupError(w, err)
			return
		}
	}
	type hit struct {
		nodeView
		Snapshot string    `json:"snapshot"`
		Time     time.Time `json:"time"`
	}
	hits := []hit{}
	err := rp.Find(ctx, snaps, match, maxSnapshotResults, func(m repo.Match) error {
		hits = append(hits, hit{viewNode(m.Path, &m.Node), m.Snapshot.ID.String(), m.Snapshot.Time})
		return nil
	})
	if err != nil {
		backupError(w, err)
		return
	}
	sendBackupJSON(w, map[string]interface{}{"results": hits, "more": len(hits) >= maxSnapshotResults})
}

// handleSnapshotDiff lists what changed from snapshot a to snapshot b.
func handleSnapshotDiff(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	a, ok := snapshotOf(w, r, rp, "a")
	if !ok {
		return
	}
	b, ok := snapshotOf(w, r, rp, "b")
	if !ok {
		return
	}
	type change struct {
		Path string    `json:"path"`
		Kind string    `json:"kind"`
		Type string    `json:"type"`
		Old  *nodeView `json:"old,omitempty"`
		New  *nodeView `json:"new,omitempty"`
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	changes := []change{}
	counts := map[string]int{}
	err := rp.Diff(ctx, a, b, func(c repo.Change) error {
		counts[c.Kind]++
		if len(changes) >= maxSnapshotResults {
			return nil
		}
		ch := change{Path: c.Path, Kind: c.Kind}
		if c.Old != nil {
			v := viewNode(c.Path, c.Old)
			ch.Old, ch.Type = &v, c.Old.Type
		}
		if c.New != nil {
			v := viewNode(c.Path, c.New)
			ch.New, ch.Type = &v, c.New.Type
		}
		changes = append(changes, ch)
		return nil
	})
	if err != nil {
		backupError(w, err)
		return
	}
	sendBackupJSON(w, map[string]interface{}{"changes": changes, "counts": counts})
}

// versionView is one version of a file.
type versionView struct {
	Snapshot string    `json:"snapshot"`
	Time     time.Time `json:"time"`  // of the newest snapshot holding it
	First    time.Time `json:"first"` // of the oldest
	Count    int       `json:"count"`
	Size     int64     `json:"size"`
	ModTime  time.Time `json:"mtime"`
	Type     string    `json:"type"`
	// DrivePath is where the version is on snapshots:/, for the owner.
	DrivePath string `json:"drivePath,omitempty"`
}

func versionsOf(ctx context.Context, rp *repo.Repository, p string) ([]versionView, error) {
	snaps, err := rp.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	vs, err := rp.Versions(ctx, snaps, p)
	if err != nil {
		return nil, err
	}
	out := make([]versionView, 0, len(vs))
	for _, v := range vs {
		out = append(out, versionView{
			Snapshot: v.Snapshot.ID.String(), Time: v.Snapshot.Time, First: v.Oldest.Time, Count: v.Count,
			Size: v.Node.Size, ModTime: v.Node.ModTime, Type: v.Node.Type,
		})
	}
	return out, nil
}

// handleSnapshotVersions lists the versions of one path of a job's backup.
func handleSnapshotVersions(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	p, err := repo.CleanPath(r.FormValue("path"))
	if err != nil || p == "" {
		utils.SendErrorResponse(w, "Not a path in a snapshot")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	out, err := versionsOf(ctx, rp, p)
	if err != nil {
		backupError(w, err)
		return
	}
	sendBackupJSON(w, out)
}

// handleSnapshotDownload sends a file of a snapshot, or a folder as a zip
// file. preview=true shows a picture or text in the browser instead.
func handleSnapshotDownload(w http.ResponseWriter, r *http.Request) {
	_, _, rp, release, ok := snapshotRepo(w, r, false)
	if !ok {
		return
	}
	defer release()
	s, ok := snapshotOf(w, r, rp, "snapshot")
	if !ok {
		return
	}
	p, err := repo.CleanPath(r.FormValue("path"))
	if err != nil {
		http.Error(w, "Not a path in a snapshot", http.StatusBadRequest)
		return
	}
	ctx := r.Context()
	n, err := rp.Lookup(ctx, s, p)
	if err != nil {
		http.Error(w, "This file is not in the snapshot", http.StatusNotFound)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if n.Type == repo.TypeDir {
		name := n.Name
		if p == "" {
			name = "snapshot " + s.Time.Local().Format("2006-01-02 15.04")
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(name+".zip"))
		zipSnapshotFolder(ctx, w, rp, s, p)
		return
	}
	if n.Type != repo.TypeFile {
		http.Error(w, "Only files and folders can be downloaded", http.StatusBadRequest)
		return
	}
	f, err := rp.OpenFile(ctx, n)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer f.Close()
	ctype := mime.TypeByExtension(strings.ToLower(path.Ext(n.Name)))
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ctype)
	previewable := strings.HasPrefix(ctype, "image/") || strings.HasPrefix(ctype, "text/plain") || ctype == "application/pdf"
	if r.FormValue("preview") == "true" && previewable {
		// Never runs as a page of this server.
		w.Header().Set("Content-Security-Policy", "sandbox")
		w.Header().Set("Content-Disposition", "inline; filename*=UTF-8''"+url.PathEscape(n.Name))
	} else {
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(n.Name))
	}
	http.ServeContent(w, r, n.Name, n.ModTime, f)
}

// zipSnapshotFolder streams a folder of a snapshot as a zip file. Errors
// after the first byte can only cut the download short.
func zipSnapshotFolder(ctx context.Context, w http.ResponseWriter, rp *repo.Repository, s *repo.Snapshot, dir string) {
	zw := zip.NewWriter(w)
	defer zw.Close()
	err := rp.Walk(ctx, s, dir, func(p string, n *repo.Node) error {
		rel := strings.TrimPrefix(strings.TrimPrefix(p, dir), "/")
		switch n.Type {
		case repo.TypeDir:
			_, err := zw.CreateHeader(&zip.FileHeader{Name: rel + "/", Modified: n.ModTime})
			return err
		case repo.TypeFile:
			method := zip.Deflate
			if compressedExt[strings.ToLower(path.Ext(n.Name))] {
				method = zip.Store
			}
			fw, err := zw.CreateHeader(&zip.FileHeader{Name: rel, Modified: n.ModTime, Method: method})
			if err != nil {
				return err
			}
			_, err = rp.WriteFile(ctx, n, fw)
			return err
		}
		return nil
	})
	if err != nil {
		systemWideLogger.PrintAndLog("Backup", "a snapshot download stopped", err)
	}
}

// compressedExt are formats a zip need not compress again.
var compressedExt = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true, ".heic": true,
	".mp3": true, ".m4a": true, ".aac": true, ".ogg": true, ".flac": true, ".opus": true,
	".mp4": true, ".mkv": true, ".mov": true, ".webm": true, ".avi": true,
	".zip": true, ".7z": true, ".rar": true, ".gz": true, ".xz": true, ".zst": true,
	".docx": true, ".xlsx": true, ".pptx": true, ".pdf": true,
}

// handleSnapshotChange pins, unpins, removes or brings back one snapshot
// (POST job, snapshot; pin also takes a reason).
func handleSnapshotChange(w http.ResponseWriter, r *http.Request) {
	userinfo, _, rp, release, ok := snapshotRepo(w, r, true)
	if !ok {
		return
	}
	defer release()
	ref := r.FormValue("snapshot")
	id, err := pack.ParseID(ref)
	if err != nil {
		utils.SendErrorResponse(w, "Give the whole snapshot id")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	opts := backupManager.BackupOptions()
	switch path.Base(r.URL.Path) {
	case "pin":
		reason := strings.TrimSpace(r.FormValue("reason"))
		if len(reason) > 200 {
			reason = reason[:200]
		}
		if reason == "" {
			reason = "Pinned by " + userinfo.Username
		}
		err = rp.Pin(ctx, id, reason, opts.Now())
	case "unpin":
		err = rp.Unpin(ctx, id)
	case "forget":
		_, err = rp.Forget(ctx, opts, []pack.ID{id})
	case "unforget":
		err = rp.Unforget(ctx, opts, id)
	}
	snapshotDriveChanged(r.FormValue("job"))
	if err != nil {
		switch {
		case errors.Is(err, repo.ErrPinned):
			utils.SendErrorResponse(w, "This snapshot is pinned; unpin it first")
		case errors.Is(err, repo.ErrNoSnapshot):
			utils.SendErrorResponse(w, "This snapshot no longer exists")
		default:
			backupError(w, err)
		}
		return
	}
	utils.SendOK(w)
}

// handleSnapshotRestore queues a restore (POST job, snapshot, paths as a
// JSON list, base, to, conflict). The folder to restore into is written as
// the user who asks.
func handleSnapshotRestore(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id := r.FormValue("job")
	if _, found := backupJobFor(userinfo, id); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	var paths []string
	if raw := r.FormValue("paths"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &paths); err != nil {
			utils.SendErrorResponse(w, "The list of files is not valid")
			return
		}
	}
	req := backupmgr.RestoreRequest{
		Snapshot: r.FormValue("snapshot"),
		Paths:    paths,
		Base:     r.FormValue("base"),
		To:       r.FormValue("to"),
		Conflict: r.FormValue("conflict"),
		User:     userinfo.Username,
	}
	if err := backupManager.RestoreNow(id, req); err != nil {
		backupError(w, err)
		return
	}
	utils.SendOK(w)
}

// handleBackupFileVersions lists the versions of one file or folder of the
// user's drives that their versioned backups hold (GET path), for the
// Backups tab of the File Manager's properties.
func handleBackupFileVersions(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, false)
	if !ok {
		return
	}
	vpath := strings.TrimSpace(r.FormValue("path"))
	if vpath == "" || !strings.Contains(vpath, ":/") {
		utils.SendErrorResponse(w, "Give a path on a drive")
		return
	}
	if !userinfo.CanRead(vpath) {
		utils.SendErrorResponse(w, "Permission Denied")
		return
	}
	type jobVersions struct {
		Job      string        `json:"job"`
		Name     string        `json:"name"`
		Path     string        `json:"path"` // inside the snapshots
		Versions []versionView `json:"versions"`
		Error    string        `json:"error,omitempty"`
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	out := []jobVersions{}
	for _, v := range backupManager.Jobs(func(j backupmgr.Job) bool {
		return j.Owner == userinfo.Username && j.Kind == backupmgr.KindVersioned
	}) {
		rel, inside := backupRelPath(v.Source, vpath)
		if !inside || rel == "" {
			continue
		}
		jv := jobVersions{Job: v.ID, Name: v.Name, Path: rel, Versions: []versionView{}}
		rp, release, err := backupManager.Repository(ctx, v.ID)
		if err != nil {
			jv.Error = err.Error()
		} else {
			if jv.Versions, err = versionsOf(ctx, rp, rel); err != nil {
				jv.Error = err.Error()
			}
			release()
		}
		for i := range jv.Versions {
			if snapshotDrive != nil {
				jv.Versions[i].DrivePath, _ = snapshotDrive.PathOf(ctx, userinfo.Username, v.ID, jv.Versions[i].Snapshot, rel)
			}
		}
		out = append(out, jv)
	}
	sendBackupJSON(w, out)
}

// backupRelPath returns where vpath is inside a job's source folder.
func backupRelPath(source, vpath string) (string, bool) {
	clean := func(p string) string {
		p = strings.ReplaceAll(p, "\\", "/")
		drive, rest, _ := strings.Cut(p, ":/")
		parts := []string{}
		for _, e := range strings.Split(rest, "/") {
			if e != "" && e != "." {
				parts = append(parts, e)
			}
		}
		return drive + ":/" + strings.Join(parts, "/")
	}
	s, p := clean(source), clean(vpath)
	if p == s {
		return "", true
	}
	prefix := strings.TrimSuffix(s, "/") + "/"
	if !strings.HasPrefix(p, prefix) {
		return "", false
	}
	return strings.TrimPrefix(p, prefix), true
}

// handleBackupKeys manages the keys of an encrypted job (POST job):
// passphrase sets a new passphrase, set saves the current passphrase or
// recovery kit again, kit makes a new recovery kit and returns it once.
func handleBackupKeys(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	id := r.FormValue("job")
	if _, found := backupJobFor(userinfo, id); !found {
		backupError(w, backupmgr.ErrNoJob)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	var err error
	switch path.Base(r.URL.Path) {
	case "passphrase":
		err = backupManager.ChangePassphrase(ctx, id, r.FormValue("passphrase"))
	case "set":
		err = backupManager.SetSecret(ctx, id, r.FormValue("passphrase"), r.FormValue("kit"))
	case "kit":
		var kit string
		if kit, err = backupManager.NewRecoveryKit(ctx, id); err == nil {
			w.Header().Set("Cache-Control", "no-store")
			sendBackupJSON(w, map[string]string{"kit": kit})
			return
		}
	}
	if err != nil {
		backupError(w, err)
		return
	}
	utils.SendOK(w)
}

// handleBackupInspect looks at the backup in a folder (POST path, and for
// an encrypted backup passphrase or kit) before it is added as a job.
func handleBackupInspect(w http.ResponseWriter, r *http.Request) {
	userinfo, ok := backupUser(w, r, true)
	if !ok {
		return
	}
	vpath := strings.TrimSpace(r.FormValue("path"))
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	in, err := backupManager.Inspect(ctx, userinfo.Username, vpath, r.FormValue("passphrase"), r.FormValue("kit"))
	if err != nil {
		backupError(w, err)
		return
	}
	out := map[string]interface{}{"backup": in}
	if in.Latest != nil {
		out["latest"] = viewSnapshot(in.Latest)
	}
	sendBackupJSON(w, out)
}
