package ocr

import (
	"bytes"
	"compress/gzip"
	"context"
	"embed"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Built in models (gzip): English, Traditional Chinese, Japanese and German
//
//go:embed tessdata/*.traineddata.gz
var builtinModels embed.FS

const (
	modelSuffix = ".traineddata"
	//Largest model accepted (the biggest tessdata_fast model is 12 MB, the
	//"best" ones reach 50 MB)
	maxModelSize = 96 << 20
	//Table entries of a model and the index of its LSTM network
	//(tessdatamanager.h: TESSDATA_NUM_ENTRIES, TESSDATA_LSTM)
	modelEntries   = 24
	modelLSTMEntry = 17
)

var (
	ErrUnknownLanguage = errors.New("unknown language")
	ErrNotInstalled    = errors.New("language not installed")
	ErrBuiltinLanguage = errors.New("built in languages cannot be removed")
	ErrInvalidModel    = errors.New("not a Tesseract LSTM model (.traineddata)")
)

// Language describes a language model
type Language struct {
	Code      string `json:"code"`      //tessdata name, e.g. "chi_tra"
	Name      string `json:"name"`      //English name
	Builtin   bool   `json:"builtin"`   //shipped inside ArozOS
	Added     bool   `json:"added"`     //downloaded or uploaded into the data folder (replaces a built in one)
	Installed bool   `json:"installed"` //can be used now
	Size      int64  `json:"size"`      //bytes of the model in use, or of the download
}

// languageName returns the English name of a model code
func languageName(code string) string {
	if c, ok := catalog[code]; ok {
		return c.Name
	}
	return code
}

// builtinCodes lists the models embedded in the binary
func builtinCodes() []string {
	entries, _ := fs.ReadDir(builtinModels, "tessdata")
	codes := []string{}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), modelSuffix+".gz") {
			codes = append(codes, strings.TrimSuffix(e.Name(), modelSuffix+".gz"))
		}
	}
	return codes
}

func isBuiltin(code string) bool {
	_, err := fs.Stat(builtinModels, "tessdata/"+code+modelSuffix+".gz")
	return err == nil
}

// addedModelPath is where a downloaded or uploaded model is kept
func (e *Engine) addedModelPath(code string) string {
	return filepath.Join(e.opt.DataDir, code+modelSuffix)
}

func (e *Engine) addedModelSize(code string) int64 {
	if e.opt.DataDir == "" {
		return -1
	}
	info, err := os.Stat(e.addedModelPath(code))
	if err != nil || info.IsDir() {
		return -1
	}
	return info.Size()
}

// Languages lists the models that can be used now, by name
func (e *Engine) Languages() []Language {
	seen := map[string]bool{}
	langs := []Language{}
	add := func(code string) {
		if seen[code] {
			return
		}
		seen[code] = true
		lang := Language{Code: code, Name: languageName(code), Builtin: isBuiltin(code), Installed: true}
		if size := e.addedModelSize(code); size >= 0 {
			lang.Added = true
			lang.Size = size
		} else if c, ok := catalog[code]; ok {
			lang.Size = c.Size
		}
		langs = append(langs, lang)
	}
	for _, code := range builtinCodes() {
		add(code)
	}
	if e.opt.DataDir != "" {
		files, _ := os.ReadDir(e.opt.DataDir)
		for _, f := range files {
			code := strings.TrimSuffix(f.Name(), modelSuffix)
			if !f.IsDir() && strings.HasSuffix(f.Name(), modelSuffix) && ValidLanguageCode(code) {
				add(code)
			}
		}
	}
	sortLanguages(langs)
	return langs
}

// Catalog lists every model that can be downloaded, marking installed ones
func (e *Engine) Catalog() []Language {
	installed := map[string]Language{}
	for _, l := range e.Languages() {
		installed[l.Code] = l
	}
	langs := []Language{}
	for code, c := range catalog {
		if l, ok := installed[code]; ok {
			langs = append(langs, l)
			continue
		}
		langs = append(langs, Language{Code: code, Name: c.Name, Size: c.Size})
	}
	sortLanguages(langs)
	return langs
}

func sortLanguages(langs []Language) {
	sort.Slice(langs, func(i, j int) bool {
		if langs[i].Name != langs[j].Name {
			return langs[i].Name < langs[j].Name
		}
		return langs[i].Code < langs[j].Code
	})
}

// HasLanguage reports whether the model of code can be used now
func (e *Engine) HasLanguage(code string) bool {
	if !ValidLanguageCode(code) {
		return false
	}
	return isBuiltin(code) || e.addedModelSize(code) >= 0
}

// ValidateModel checks that data is a Tesseract model with an LSTM network,
// the only kind this engine runs. It reads the header only.
func ValidateModel(data []byte) error {
	if len(data) < 4+8*modelEntries {
		return ErrInvalidModel
	}
	n := int(int32(binary.LittleEndian.Uint32(data)))
	if n < modelLSTMEntry+1 || n > 64 || len(data) < 4+8*n {
		return ErrInvalidModel
	}
	headerEnd := int64(4 + 8*n)
	last := headerEnd - 1
	for i := 0; i < n; i++ {
		off := int64(binary.LittleEndian.Uint64(data[4+8*i:]))
		if off == -1 {
			if i == modelLSTMEntry {
				return fmt.Errorf("%w: the model has no LSTM network", ErrInvalidModel)
			}
			continue
		}
		if off < headerEnd || off >= int64(len(data)) || off <= last {
			return ErrInvalidModel
		}
		last = off
	}
	return nil
}

// AddLanguage stores a model (a downloaded or uploaded .traineddata file)
// as code. A model added for a built in language is used instead of it.
func (e *Engine) AddLanguage(code string, r io.Reader) error {
	if !ValidLanguageCode(code) {
		return ErrUnknownLanguage
	}
	if e.opt.DataDir == "" {
		return errors.New("no folder to keep languages in")
	}
	data, err := io.ReadAll(io.LimitReader(r, maxModelSize+1))
	if err != nil {
		return err
	}
	if len(data) > maxModelSize {
		return errors.New("model too large")
	}
	if err := ValidateModel(data); err != nil {
		return err
	}
	if err := os.MkdirAll(e.opt.DataDir, 0755); err != nil {
		return err
	}
	tmp := e.addedModelPath(code) + ".part"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	if err := os.Rename(tmp, e.addedModelPath(code)); err != nil {
		os.Remove(tmp)
		return err
	}
	e.languagesChanged()
	return nil
}

// DownloadLanguage fetches the model of code from tessdata_fast
func (e *Engine) DownloadLanguage(ctx context.Context, code string) error {
	if _, ok := catalog[code]; !ok {
		return ErrUnknownLanguage
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.downloadURL+code+modelSuffix, nil)
	if err != nil {
		return err
	}
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download failed: %s", resp.Status)
	}
	return e.AddLanguage(code, resp.Body)
}

// RemoveLanguage deletes an added model. A built in language goes back to
// its built in model; removing a built in one that was never replaced fails.
func (e *Engine) RemoveLanguage(code string) error {
	if !ValidLanguageCode(code) {
		return ErrUnknownLanguage
	}
	if e.addedModelSize(code) < 0 {
		if isBuiltin(code) {
			return ErrBuiltinLanguage
		}
		return ErrNotInstalled
	}
	if err := os.Remove(e.addedModelPath(code)); err != nil {
		return err
	}
	e.languagesChanged()
	return nil
}

/*
	Models as the engine sees them

	The WebAssembly module reads /tessdata/<code>.traineddata through WASI.
	modelFS serves those files: an added model from the data folder first,
	else the built in one, decompressed once and kept while the engine runs.
*/

type modelFS struct {
	e *Engine
}

func (m modelFS) Open(name string) (fs.File, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	if name == "." {
		return &modelDir{e: m.e}, nil
	}
	code := strings.TrimSuffix(name, modelSuffix)
	if code == name || !ValidLanguageCode(code) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrNotExist}
	}
	if m.e.addedModelSize(code) >= 0 {
		return os.Open(m.e.addedModelPath(code))
	}
	data, err := m.e.builtinModel(code)
	if err != nil {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrNotExist}
	}
	return &memFile{Reader: bytes.NewReader(data), info: memInfo{name: name, size: int64(len(data))}}, nil
}

// builtinModel returns the decompressed built in model of code
func (e *Engine) builtinModel(code string) ([]byte, error) {
	e.modelMu.Lock()
	defer e.modelMu.Unlock()
	if data, ok := e.models[code]; ok {
		return data, nil
	}
	f, err := builtinModels.Open("tessdata/" + code + modelSuffix + ".gz")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(zr)
	if err != nil {
		return nil, err
	}
	e.models[code] = data
	return data, nil
}

// dropModels forgets the decompressed built in models
func (e *Engine) dropModels() {
	e.modelMu.Lock()
	e.models = map[string][]byte{}
	e.modelMu.Unlock()
}

type memInfo struct {
	name string
	size int64
	dir  bool
}

func (i memInfo) Name() string { return i.name }
func (i memInfo) Size() int64  { return i.size }
func (i memInfo) Mode() fs.FileMode {
	if i.dir {
		return fs.ModeDir | 0555
	}
	return 0444
}
func (i memInfo) ModTime() time.Time { return time.Time{} }
func (i memInfo) IsDir() bool        { return i.dir }
func (i memInfo) Sys() any           { return nil }

type memFile struct {
	*bytes.Reader
	info memInfo
}

func (f *memFile) Stat() (fs.FileInfo, error) { return f.info, nil }
func (f *memFile) Close() error               { return nil }

// modelDir is the /tessdata folder itself
type modelDir struct {
	e    *Engine
	read bool
}

func (d *modelDir) Stat() (fs.FileInfo, error) { return memInfo{name: ".", dir: true}, nil }
func (d *modelDir) Read([]byte) (int, error) {
	return 0, &fs.PathError{Op: "read", Path: ".", Err: fs.ErrInvalid}
}
func (d *modelDir) Close() error { return nil }

func (d *modelDir) ReadDir(n int) ([]fs.DirEntry, error) {
	if d.read {
		if n > 0 {
			return nil, io.EOF
		}
		return nil, nil
	}
	d.read = true
	entries := []fs.DirEntry{}
	for _, l := range d.e.Languages() {
		entries = append(entries, fs.FileInfoToDirEntry(memInfo{name: l.Code + modelSuffix, size: l.Size}))
	}
	return entries, nil
}

var (
	_ fs.FS          = modelFS{}
	_ fs.ReadDirFile = (*modelDir)(nil)
	_ io.Seeker      = (*memFile)(nil)
)
