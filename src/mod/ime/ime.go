package ime

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/info/logger"
)

/*
	ime.go

	Input methods of the web desktop and Drive. An input method is a web app of
	the group IME with an ime.json in its folder, which says what to show in
	the switcher, which scripts to load and which options it has. It runs in
	the browser (web/script/ime/); here is what every user picked: which input
	methods are turned on, the hotkey, their options and the words they learned.
*/

// Group is the module group whose web apps are looked at.
const Group = "IME"

// ManifestFile is what makes a web app of the group an input method.
const ManifestFile = "ime.json"

// DefaultHotkey switches to the next input method until the user picks another.
const DefaultHotkey = "Ctrl+Space"

const (
	maxManifestSize = 64 << 10
	maxEnabled      = 16
	maxOptions      = 40
	maxOptionLength = 64
	maxLearned      = 4000 // words of one input method
	maxWordLength   = 80   // characters of one of them
	maxTimes        = 1000000
)

var (
	idPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	hotkeyPattern = regexp.MustCompile(`^((Ctrl|Alt|Shift|Meta)\+){1,4}[A-Za-z][A-Za-z0-9]{0,23}$|^[A-Z][A-Za-z0-9]{1,23}$`)
	scriptPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*)*\.js$`)
)

// Module is a web app that may hold an input method.
type Module struct {
	Name    string
	Folder  string // where it was registered from, "web/ZhuyinIME"
	Version string
	Icon    string
	Page    string // its start page, "ZhuyinIME/index.html"
}

// Choice is one value of an option of the kind "select".
type Choice struct {
	Value string            `json:"value"`
	Label map[string]string `json:"label"` // by language, "en-us" always there
}

// Option is a setting of an input method, shown on the settings page.
type Option struct {
	ID      string            `json:"id"`
	Type    string            `json:"type"` // "bool" or "select"
	Default interface{}       `json:"default"`
	Label   map[string]string `json:"label"`
	Desc    map[string]string `json:"desc,omitempty"`
	Choices []Choice          `json:"choices,omitempty"`
}

// Method is an input method as its ime.json describes it.
type Method struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`         // "Zhuyin IME"
	NativeName   string   `json:"nativeName"`   // in its own language
	Language     string   `json:"language"`     // "zh-TW"
	LanguageName string   `json:"languageName"` // the language in itself
	Label        string   `json:"label"`        // what the switcher shows, a character or two
	AltLabel     string   `json:"altLabel,omitempty"`
	Scripts      []string `json:"scripts"`
	Options      []Option `json:"options,omitempty"`

	// Filled in from the module.
	Folder  string `json:"folder"`
	Version string `json:"version"`
	Icon    string `json:"icon,omitempty"`
	Page    string `json:"page,omitempty"` // explains the keys and has a field to try them
}

// Preference is what a user set up.
type Preference struct {
	Enabled []string                          `json:"enabled"` // ids, in the order the hotkey goes through
	Hotkey  string                            `json:"hotkey"`  // "" for none
	Options map[string]map[string]interface{} `json:"options"` // by id of the input method and the option
}

// Manager keeps the settings of every user.
type Manager struct {
	db      *database.Database
	table   string
	webRoot string
}

// NewManager stores settings in a table of the database and looks for input
// methods below the web root.
func NewManager(db *database.Database, table string, webRoot string) (*Manager, error) {
	if db == nil {
		return nil, errors.New("no database given")
	}
	if err := db.NewTable(table); err != nil {
		return nil, err
	}
	return &Manager{db: db, table: table, webRoot: webRoot}, nil
}

// Methods returns the input methods among some web apps, by name. One with a
// broken ime.json is left out and logged.
func (m *Manager) Methods(modules []Module) []Method {
	methods := []Method{}
	seen := map[string]bool{}
	for _, module := range modules {
		method, err := m.readMethod(module)
		if errors.Is(err, os.ErrNotExist) {
			continue // another tool of the group, like the on screen keyboard
		}
		if err == nil && seen[method.ID] {
			err = errors.New("another input method has the id " + method.ID)
		}
		if err != nil {
			logger.PrintAndLog("IME", "Input method of "+module.Name+" ignored", err)
			continue
		}
		seen[method.ID] = true
		methods = append(methods, *method)
	}
	sort.SliceStable(methods, func(a, b int) bool { return methods[a].Name < methods[b].Name })
	return methods
}

func (m *Manager) readMethod(module Module) (*Method, error) {
	folder, isWebApp := strings.CutPrefix(module.Folder, "web/")
	if !isWebApp || folder != filepath.Base(folder) || folder == ".." || folder == "." {
		return nil, os.ErrNotExist
	}
	path := filepath.Join(m.webRoot, folder, ManifestFile)
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > maxManifestSize {
		return nil, errors.New(ManifestFile + " is too big")
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	methods, err := ParseMethods(content)
	if err != nil {
		return nil, err
	}
	method := methods[0]
	if len(methods) > 1 {
		if method = methodNamed(methods, module.Name); method == nil {
			return nil, errors.New(ManifestFile + " has no input method of that name")
		}
	}
	method.Folder = folder
	method.Version = module.Version
	method.Icon = module.Icon
	method.Page = module.Page
	return method, nil
}

func methodNamed(methods []*Method, name string) *Method {
	for _, method := range methods {
		if method.Name == name {
			return method
		}
	}
	return nil
}

// ParseMethods reads and checks an ime.json. It holds one input method, or a
// list of them when the folder registers several web apps, which are then told
// apart by their names.
func ParseMethods(content []byte) ([]*Method, error) {
	entries := []json.RawMessage{content}
	if bytes.HasPrefix(bytes.TrimSpace(content), []byte("[")) {
		entries = nil
		if err := json.Unmarshal(content, &entries); err != nil {
			return nil, err
		}
	}
	if len(entries) == 0 {
		return nil, errors.New("no input method given")
	}
	methods := []*Method{}
	for _, entry := range entries {
		method, err := ParseMethod(entry)
		if err != nil {
			return nil, err
		}
		methods = append(methods, method)
	}
	return methods, nil
}

// ParseMethod reads and checks one input method of an ime.json.
func ParseMethod(content []byte) (*Method, error) {
	method := Method{}
	if err := json.Unmarshal(content, &method); err != nil {
		return nil, err
	}
	switch {
	case !idPattern.MatchString(method.ID):
		return nil, errors.New("id must be made of lowercase letters and digits")
	case method.Name == "" || method.Label == "":
		return nil, errors.New("name and label are needed")
	case len(method.Scripts) == 0:
		return nil, errors.New("no scripts given")
	case len(method.Options) > maxOptions:
		return nil, errors.New("too many options")
	}
	for _, script := range method.Scripts {
		if !scriptPattern.MatchString(script) {
			return nil, errors.New("scripts must be .js files in the folder of the app, not " + script)
		}
	}
	for _, option := range method.Options {
		if err := option.check(); err != nil {
			return nil, err
		}
	}
	return &method, nil
}

func (o Option) check() error {
	if o.ID == "" || o.Label["en-us"] == "" {
		return errors.New("every option needs an id and an en-us label")
	}
	switch o.Type {
	case "bool":
		if _, ok := o.Default.(bool); ok {
			return nil
		}
	case "select":
		value, ok := o.Default.(string)
		for _, choice := range o.Choices {
			if ok && choice.Value == value {
				return nil
			}
		}
	}
	return errors.New("option " + o.ID + " has no valid type or default")
}

// ValidHotkey reports whether a hotkey can be used: modifiers and a key
// ("Ctrl+Space"), two modifiers or more ("Ctrl+Shift"), or a key that types
// nothing on its own ("F8"). "" stands for none.
func ValidHotkey(hotkey string) bool {
	if hotkey == "" {
		return true
	}
	if !hotkeyPattern.MatchString(hotkey) {
		return false
	}
	seen := map[string]bool{}
	key := ""
	for _, part := range strings.Split(hotkey, "+") {
		if seen[part] {
			return false
		}
		seen[part] = true
		switch part {
		case "Ctrl", "Alt", "Shift", "Meta":
		default:
			key = part
		}
	}
	if key == "" {
		return len(seen) >= 2
	}
	if seen["Ctrl"] || seen["Alt"] || seen["Meta"] {
		return true
	}
	return !typesText(key)
}

// typesText reports whether a key (a KeyboardEvent.code) is needed for typing.
func typesText(code string) bool {
	for _, prefix := range []string{"Key", "Digit", "Numpad", "Arrow", "Bracket"} {
		if strings.HasPrefix(code, prefix) {
			return true
		}
	}
	switch code {
	case "Space", "Enter", "Backspace", "Tab", "Escape", "Minus", "Equal", "Semicolon", "Quote", "Comma", "Period", "Slash", "Backslash", "Backquote":
		return true
	}
	return false
}

// Preference returns what a user set up, or the defaults: only English.
func (m *Manager) Preference(username string) Preference {
	preference := Preference{Hotkey: DefaultHotkey}
	if m.db.KeyExists(m.table, preferenceKey(username)) {
		if err := m.db.Read(m.table, preferenceKey(username), &preference); err != nil {
			logger.PrintAndLog("IME", "Could not read the input methods of "+username, err)
			preference = Preference{Hotkey: DefaultHotkey}
		}
	}
	if preference.Enabled == nil {
		preference.Enabled = []string{}
	}
	if preference.Options == nil {
		preference.Options = map[string]map[string]interface{}{}
	}
	return preference
}

// SetPreference checks and saves what a user set up.
func (m *Manager) SetPreference(username string, preference Preference) error {
	if !ValidHotkey(preference.Hotkey) {
		return errors.New("This hotkey cannot be used")
	}
	if len(preference.Enabled) > maxEnabled || len(preference.Options) > maxEnabled*2 {
		return errors.New("Too many input methods")
	}
	enabled := []string{}
	seen := map[string]bool{}
	for _, id := range preference.Enabled {
		if !idPattern.MatchString(id) {
			return errors.New("Unknown input method")
		}
		if !seen[id] {
			seen[id] = true
			enabled = append(enabled, id)
		}
	}
	for id, options := range preference.Options {
		if !idPattern.MatchString(id) || len(options) > maxOptions {
			return errors.New("Unknown input method")
		}
		for name, value := range options {
			text, isText := value.(string)
			if _, isBool := value.(bool); name == "" || len(name) > maxOptionLength || !(isBool || isText && len(text) <= maxOptionLength) {
				return errors.New("Invalid option")
			}
		}
	}
	preference.Enabled = enabled
	return m.db.Write(m.table, preferenceKey(username), preference)
}

// Learned returns the words a user picked in an input method, and how often.
func (m *Manager) Learned(username string, id string) map[string]int {
	words := map[string]int{}
	if idPattern.MatchString(id) && m.db.KeyExists(m.table, learnedKey(username, id)) {
		if err := m.db.Read(m.table, learnedKey(username, id), &words); err != nil {
			logger.PrintAndLog("IME", "Could not read the learned words of "+username, err)
			return map[string]int{}
		}
	}
	return words
}

// SetLearned replaces the learned words of a user. No words clears them.
func (m *Manager) SetLearned(username string, id string, words map[string]int) error {
	if !idPattern.MatchString(id) {
		return errors.New("Unknown input method")
	}
	if len(words) > maxLearned {
		return errors.New("Too many words")
	}
	if len(words) == 0 {
		return m.db.Delete(m.table, learnedKey(username, id))
	}
	kept := make(map[string]int, len(words))
	for word, times := range words {
		if word == "" || times <= 0 || utf8.RuneCountInString(word) > maxWordLength {
			continue
		}
		kept[word] = min(times, maxTimes)
	}
	return m.db.Write(m.table, learnedKey(username, id), kept)
}

// Forget removes everything kept about a user, whose account is gone.
func (m *Manager) Forget(username string) error {
	m.db.Delete(m.table, preferenceKey(username))
	entries, err := m.db.ListTableWithPrefix(m.table, "learned/")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		// learned/<input method>/<user>
		parts := strings.SplitN(string(entry[0]), "/", 3)
		if len(parts) == 3 && parts[2] == username {
			if err := m.db.Delete(m.table, string(entry[0])); err != nil {
				return err
			}
		}
	}
	return nil
}

func preferenceKey(username string) string {
	return "preference/" + username
}

func learnedKey(username string, id string) string {
	return "learned/" + id + "/" + username
}
