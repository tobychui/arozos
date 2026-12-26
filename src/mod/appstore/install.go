package appstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

/*
	install.go

	Installs an app as a compose stack, the same kind Docker Manager makes, so
	it starts with the server and can be looked at and edited there. What the
	store has to know about it later is in appstore.json next to the compose
	file, and goes when the stack is deleted.
*/

const (
	recordFile     = "appstore.json"
	cleanupTimeout = 3 * time.Minute
)

// Engine runs the stacks. output gets the lines Docker prints
type Engine interface {
	Containers() ([]Container, error)
	Stacks() ([]string, error)
	Volumes() ([]string, error) //Names of the Docker volumes
	StackFile(name string) (string, error)
	StackFolder(name string) string

	//Check returns the file as `docker compose config --format json` prints it
	Check(name string, content string) (string, error)
	Save(name string, content string) error
	Pull(ctx context.Context, name string, output func(string)) error
	Start(ctx context.Context, name string, output func(string)) error
	Stop(ctx context.Context, name string, volumes bool, output func(string)) error
	Logs(name string, lines int) string

	//Remove deletes the folder of a stack that was stopped
	Remove(name string) error
}

// Listing is what Container Apps needs to open an app
type Listing struct {
	Stack  string
	Title  string
	Image  string
	Icon   []byte //A picture a browser can show, or nil
	Web    WebPage
	Groups []string
	User   string //Who installed it
}

// Record describes an installed app
type Record struct {
	Source      string
	SourceURL   string
	App         string
	Title       string
	Version     string
	DataFolder  string
	Answers     Answers
	Edited      bool   //The compose file was changed by hand in the dialog
	Hash        string //SHA-256 of the compose file as it was installed
	User        string
	InstalledAt int64
	Ready       bool //False while the install runs
}

// Request asks for an install
type Request struct {
	Source   string
	App      string
	Lang     string
	Answers  Answers
	Compose  string   //Edited by hand, "" for the store's one with the answers
	Accepted []string //Ids of the dangerous access that was agreed to
}

// Reply is what came of a request. Without a job, Problems or Access say why
type Reply struct {
	Job      string
	Compose  string
	Problems []Problem
	Access   []Access
}

// InstalledApp is an app of the store that is on this server
type InstalledApp struct {
	Name        string
	Source      string
	App         string
	Title       string
	Version     string
	State       string //running, restarting, stopped
	Slug        string //In Container Apps, "" when it is not there
	InstalledAt int64
	DataFolders []string //Deleted with it if asked to
}

// prepared is a request that was worked out
type prepared struct {
	detail *Detail
	place  Place
	text   string
	review *review
}

// prepare makes the final compose file of a request and checks it
func (m *Manager) prepare(request Request) (*prepared, []Problem, error) {
	detail, err := m.Detail(request.Source, request.App)
	if err != nil {
		return nil, nil, err
	}
	if reason := unsupported(detail.App, m.opts.Architecture()); reason != "" {
		return nil, []Problem{{Code: reason}}, nil
	}
	around, err := m.look()
	if err != nil {
		return nil, nil, err
	}
	place := m.place()
	name := request.Answers.Name
	if !validProjectName(name) {
		return nil, []Problem{{Code: "name", Detail: name}}, nil
	}
	if around.names[name] {
		return nil, []Problem{{Code: "nameused", Detail: name}}, nil
	}

	text := request.Compose
	if text == "" {
		rendered, problems, err := renderCompose(detail.Compose, place, request.Answers)
		if err != nil {
			return nil, nil, err
		}
		if len(problems) > 0 {
			return nil, problems, nil
		}
		text = rendered
	}
	canonical, err := m.opts.Engine.Check(name, text)
	if err != nil {
		return nil, []Problem{{Code: "compose", Detail: clip(err.Error(), 2000)}}, nil
	}
	result, err := reviewCompose(canonical, place, around, request.Answers.Web)
	if err != nil {
		return nil, nil, err
	}
	return &prepared{detail: detail, place: place, text: text, review: result}, result.problems, nil
}

// Preview shows what an install would run
func (m *Manager) Preview(request Request) (*Reply, error) {
	result, problems, err := m.prepare(request)
	if err != nil {
		return nil, err
	}
	reply := &Reply{Problems: problems, Access: []Access{}}
	if result != nil {
		reply.Compose, reply.Access = result.text, result.review.access
	}
	return reply, nil
}

// notAccepted returns the dangerous access nobody agreed to
func notAccepted(access []Access, accepted []string) []Access {
	agreed := map[string]bool{}
	for _, id := range accepted {
		agreed[id] = true
	}
	results := []Access{}
	for _, item := range access {
		if item.Danger && !agreed[item.ID] {
			results = append(results, item)
		}
	}
	return results
}

// Install checks a request and starts the install
func (m *Manager) Install(request Request, user string) (*Reply, error) {
	if m.Settings().DataFolder == "" {
		return nil, errors.New("Choose the folder for the data of apps first")
	}
	//One at a time, so that two installs do not get the same port
	m.installMu.Lock()
	defer m.installMu.Unlock()
	result, problems, err := m.prepare(request)
	if err != nil {
		return nil, err
	}
	if len(problems) > 0 {
		return &Reply{Problems: problems, Access: []Access{}}, nil
	}
	if missing := notAccepted(result.review.access, request.Accepted); len(missing) > 0 {
		return &Reply{Problems: []Problem{}, Access: missing}, nil
	}

	name := request.Answers.Name
	if err := m.opts.Engine.Save(name, result.text); err != nil {
		m.opts.Engine.Remove(name)
		return nil, err
	}
	sum := sha256.Sum256([]byte(result.text))
	record := Record{
		Source: request.Source, App: request.App, Title: m.freeTitle(result.detail.Title.In(request.Lang), name), Version: result.detail.Version,
		DataFolder: result.place.DataDir, Answers: request.Answers, Edited: request.Compose != "", Hash: hex.EncodeToString(sum[:]),
		User: user, InstalledAt: time.Now().Unix(),
	}
	if source, ok := m.enabledSource(request.Source); ok {
		record.SourceURL = source.URL
	}
	if err := m.saveRecord(name, record); err != nil {
		m.opts.Engine.Remove(name)
		return nil, err
	}
	//Also for a second try, when a database was already made with a password
	m.remember(request.Source, request.App, request.Answers, m.volumesOf(name))

	id, err := m.startJob(JobInfo{Kind: "install", Name: name, Title: record.Title, Source: request.Source, App: request.App},
		func(ctx context.Context, j *job) error { return m.runInstall(ctx, j, record, result.review.folders) })
	if err != nil {
		m.opts.Engine.Remove(name)
		return nil, err
	}
	m.opts.Log(user+" installs the store app "+name, nil)
	return &Reply{Job: id, Problems: []Problem{}, Access: []Access{}}, nil
}

// freeTitle tells a second copy of an app from the first one
func (m *Manager) freeTitle(title string, name string) string {
	stacks, _ := m.opts.Engine.Stacks()
	for _, stack := range stacks {
		if record, ok := m.record(stack); ok && stack != name && record.Title == title {
			return title + " (" + name + ")"
		}
	}
	return title
}

// runInstall does the work of an install, and undoes it when a step fails
func (m *Manager) runInstall(ctx context.Context, j *job, record Record, folders []newFolder) (err error) {
	name := j.snapshot().Name
	created := []string{}
	defer func() {
		if err == nil {
			return
		}
		m.undoInstall(name, j)
		removeEmpty(created)
	}()

	j.stage("folders")
	for _, folder := range folders {
		made, err := makeFolder(folder.path, folder.userID, folder.groupID)
		created = append(created, made...)
		if err != nil {
			return err
		}
	}
	j.stage("pull")
	if err := m.opts.Engine.Pull(ctx, name, j.output); err != nil {
		return err
	}
	j.stage("start")
	if err := m.opts.Engine.Start(ctx, name, j.output); err != nil {
		return err
	}
	j.stage("check")
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(m.settleTime):
	}
	if code, container := m.trouble(name); code != "" {
		for _, line := range strings.Split(m.opts.Engine.Logs(name, 30), "\n") {
			j.output(line)
		}
		j.warn(code, container)
	}

	//From here on the app stays, whatever happens
	j.stage("publish")
	if err := m.publish(name, record); err != nil {
		j.output(err.Error())
		j.warn("publish", err.Error())
	}
	return nil
}

// undoInstall takes a stack away that did not start
func (m *Manager) undoInstall(name string, j *job) {
	//The reason is often only in the log of a container
	for _, line := range strings.Split(m.opts.Engine.Logs(name, 50), "\n") {
		j.output(line)
	}
	ctx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
	defer cancel()
	if err := m.opts.Engine.Stop(ctx, name, false, j.output); err != nil {
		m.opts.Log("Unable to stop the store app "+name, err)
	}
	if err := m.opts.Engine.Remove(name); err != nil {
		m.opts.Log("Unable to delete the stack "+name, err)
	}
}

// trouble looks for a container that does not keep running
func (m *Manager) trouble(name string) (code string, container string) {
	containers, err := m.opts.Engine.Containers()
	if err != nil {
		return "", ""
	}
	for _, container := range containers {
		if container.Project != name {
			continue
		}
		if container.State == "restarting" || container.Restarts > 0 {
			return "restarting", container.Name
		}
		if container.State == "exited" && container.ExitCode != 0 {
			return "exited", container.Name
		}
	}
	return "", ""
}

// publish adds the app to Container Apps and marks the install as complete.
// When that fails the install stays incomplete, and ResumeInstalls tries again
func (m *Manager) publish(name string, record Record) error {
	if record.Answers.Web.Port > 0 && m.opts.Published(name) == "" {
		listing := Listing{Stack: name, Title: record.Title, Web: record.Answers.Web, Groups: record.Answers.Groups, User: record.User}
		if icon, _, err := m.Image(record.Source, record.App, "icon", 0); err == nil {
			listing.Icon = icon
		}
		if detail, err := m.Detail(record.Source, record.App); err == nil && len(detail.Images) > 0 {
			listing.Image = detail.Images[0]
		}
		if err := m.opts.Publish(listing); err != nil {
			return err
		}
	}
	record.Ready = true
	return m.saveRecord(name, record)
}

// ResumeInstalls completes installs that a restart of the server cut short.
// Their stacks start with the server like any other
func (m *Manager) ResumeInstalls() {
	if !m.opts.Available() {
		return
	}
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return
	}
	for _, name := range stacks {
		if record, ok := m.record(name); ok && !record.Ready {
			m.opts.Log("Completing the install of the store app "+name, m.publish(name, record))
		}
	}
}

// Uninstall stops an app and deletes its stack. Its data stays unless
// deleteData is set
func (m *Manager) Uninstall(name string, deleteData bool, user string) (string, error) {
	record, ok := m.record(name)
	if !ok {
		return "", errors.New("This app was not installed from a store")
	}
	id, err := m.startJob(JobInfo{Kind: "uninstall", Name: name, Title: record.Title, Source: record.Source, App: record.App},
		func(ctx context.Context, j *job) error { return m.runUninstall(j, name, record, deleteData) })
	if err == nil {
		m.opts.Log(user+" uninstalls the store app "+name, nil)
	}
	return id, err
}

// runUninstall does the work of an uninstall
func (m *Manager) runUninstall(j *job, name string, record Record, deleteData bool) error {
	folders := m.ownFolders(name, record.DataFolder)
	volumes := m.volumesOf(name)
	//Docker removes all volumes of a stack or none
	shared := []string{}
	if deleteData {
		shared = m.sharedVolumes(name)
	}
	j.stage("stop")
	if err := m.opts.Engine.Stop(context.Background(), name, deleteData && len(shared) == 0, j.output); err != nil {
		return err
	}
	j.stage("delete")
	if err := m.opts.Engine.Remove(name); err != nil {
		return err
	}
	m.opts.Unpublish(name)
	if !deleteData {
		m.remember(record.Source, record.App, record.Answers, volumes)
		return nil
	}
	m.forget(record.Source, record.App)
	if err := removeFolders(folders, record.DataFolder); err != nil {
		j.output(err.Error())
		j.warn("data", err.Error())
	}
	if len(shared) > 0 {
		kept := "the Docker volumes were kept, as another stack uses " + strings.Join(shared, ", ")
		j.output(kept)
		j.warn("data", kept)
	}
	return nil
}

/* ---------- Records ---------- */

func (m *Manager) recordPath(name string) string {
	return filepath.Join(m.opts.Engine.StackFolder(name), recordFile)
}

// saveRecord writes the record of an app. It holds its passwords
func (m *Manager) saveRecord(name string, record Record) error {
	js, err := json.MarshalIndent(record, "", "\t")
	if err != nil {
		return err
	}
	temporary := m.recordPath(name) + ".tmp"
	if err := os.WriteFile(temporary, js, 0600); err != nil {
		return err
	}
	return os.Rename(temporary, m.recordPath(name))
}

// record reads the record of a stack; ok is false when it is not from a store
func (m *Manager) record(name string) (Record, bool) {
	record := Record{}
	js, err := os.ReadFile(m.recordPath(name))
	if err != nil || json.Unmarshal(js, &record) != nil {
		return Record{}, false
	}
	return record, true
}

// Installed lists the apps that came from a store
func (m *Manager) Installed() ([]InstalledApp, error) {
	results := []InstalledApp{}
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return results, err
	}
	containers, err := m.opts.Engine.Containers()
	if err != nil {
		return results, err
	}
	states := map[string]string{}
	for _, container := range containers {
		switch {
		case container.State == "restarting":
			states[container.Project] = "restarting"
		case container.State == "running" && states[container.Project] == "":
			states[container.Project] = "running"
		}
	}
	for _, name := range stacks {
		record, ok := m.record(name)
		if !ok || (!record.Ready && m.working(name)) {
			continue //Not from a store, or not installed yet
		}
		app := InstalledApp{
			Name: name, Source: record.Source, App: record.App, Title: record.Title, Version: record.Version,
			State: states[name], Slug: m.opts.Published(name), InstalledAt: record.InstalledAt,
			DataFolders: m.ownFolders(name, record.DataFolder),
		}
		if app.State == "" {
			app.State = "stopped"
		}
		results = append(results, app)
	}
	return results, nil
}

// SetDataFolder chooses where new apps keep their data. Installed ones stay
// where they are
func (m *Manager) SetDataFolder(folder string) error {
	folder = strings.TrimSpace(folder)
	if folder == "" || !filepath.IsAbs(folder) || strings.ContainsAny(folder, "\x00\r\n") {
		return errors.New("Enter the full path of a folder")
	}
	folder = filepath.Clean(folder)
	if folder == filepath.Dir(folder) || inSystemFolder(folder) {
		return errors.New("This folder belongs to the operating system")
	}
	userID, groupID := appUser(folder)
	if _, err := makeFolder(folder, userID, groupID); err != nil {
		return err
	}
	settings := m.Settings()
	settings.DataFolder = folder
	return m.SetSettings(settings)
}
