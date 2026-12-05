// Package ocr reads the text in pictures.
//
// The engine is Tesseract 5 with its LSTM models, compiled to WebAssembly
// (engine/tesseract.wasm.gz, built by scripts/tesseract from pinned sources) and
// run with wazero. It needs no CGO, no system library and no external
// program, and behaves the same on every platform ArozOS is built for: the
// WebAssembly is compiled to machine code on amd64 and arm64, and interpreted
// (much slower) elsewhere.
//
// Nothing runs until the first picture is read. Each worker is one
// WebAssembly instance holding the models of one set of languages; workers
// are reused, rebuilt after a failure, and freed when idle.
package ocr

import (
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"image"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

//go:embed engine/tesseract.wasm.gz
var engineWasm []byte

// Page segmentation modes of Tesseract, by name
var pageModes = map[string]int32{
	"auto":   3,  //PSM_AUTO: columns, blocks and lines in reading order
	"column": 4,  //PSM_SINGLE_COLUMN
	"block":  6,  //PSM_SINGLE_BLOCK
	"line":   7,  //PSM_SINGLE_LINE
	"word":   8,  //PSM_SINGLE_WORD
	"sparse": 11, //PSM_SPARSE_TEXT: as much text as possible, in no order (photos)
}

const (
	defaultTimeout = 2 * time.Minute
	maxTimeout     = 10 * time.Minute
	defaultMaxSide = 2400
	//A worker is rebuilt once its memory passes this, so one huge picture
	//does not keep its memory forever
	recycleMemory = 768 << 20
	//Hard memory limit of a worker (64 KiB pages): 1.5 GiB
	memoryLimitPages = 24576
)

var (
	ErrClosed       = errors.New("ocr engine closed")
	ErrNoLanguage   = errors.New("no language given")
	ErrEmptyPicture = errors.New("picture has no pixels")
)

// Options configures an Engine
type Options struct {
	DataDir  string        //Folder of downloaded and uploaded models (<code>.traineddata)
	CacheDir string        //Compiled code cache, so a restart skips compiling ("" for none)
	Workers  int           //Pictures read at the same time (default: 1, or 2 with 8+ CPUs)
	IdleTime time.Duration //Idle workers are freed after this (default 2 minutes)
}

// RecognizeOptions configures one reading
type RecognizeOptions struct {
	Languages     []string      //Model codes, e.g. ["eng", "chi_tra"] (default ["eng"])
	Mode          string        //Page mode: auto, sparse, column, block, line, word (default auto)
	MinConfidence float64       //Words below this confidence (0-100) are dropped
	MaxSide       int           //The longer side is scaled down to this (default 2400)
	Timeout       time.Duration //Time limit; what was read so far is returned (default 2 minutes)
}

// Engine reads text in pictures. It is safe for concurrent use.
type Engine struct {
	opt         Options
	httpClient  *http.Client
	downloadURL string

	mu       sync.Mutex
	closed   bool
	rt       wazero.Runtime
	compiled wazero.CompiledModule
	cache    wazero.CompilationCache
	idle     []*worker
	nextID   int
	lastUse  time.Time
	sweep    *time.Timer
	tokens   chan struct{} //one per running worker

	modelMu sync.Mutex
	models  map[string][]byte //decompressed built in models
}

// NewEngine returns an engine; nothing is loaded until the first reading
func NewEngine(opt Options) *Engine {
	if opt.Workers <= 0 {
		opt.Workers = 1
		if runtime.NumCPU() >= 8 {
			opt.Workers = 2
		}
	}
	if opt.IdleTime <= 0 {
		opt.IdleTime = 2 * time.Minute
	}
	return &Engine{
		opt:         opt,
		httpClient:  &http.Client{Timeout: 10 * time.Minute},
		downloadURL: tessdataURL,
		tokens:      make(chan struct{}, opt.Workers),
		models:      map[string][]byte{},
	}
}

// Version returns the version of the Tesseract engine
func Version() string {
	return "5.5.5"
}

// Close frees every worker. Readings in progress fail.
func (e *Engine) Close() {
	e.mu.Lock()
	e.closed = true
	idle := e.idle
	e.idle = nil
	rt := e.rt
	e.rt, e.compiled = nil, nil
	if e.sweep != nil {
		e.sweep.Stop()
	}
	e.mu.Unlock()
	ctx := context.Background()
	for _, w := range idle {
		w.close(ctx)
	}
	if rt != nil {
		rt.Close(ctx)
	}
	e.dropModels()
}

// Result is the text read from a picture. Boxes are in pixels of the
// picture given to Recognize.
type Result struct {
	Text       string        `json:"text"`       //Lines joined with \n, blocks with a blank line
	Confidence float64       `json:"confidence"` //Mean word confidence, 0-100
	Lines      []Line        `json:"lines"`
	Width      int           `json:"width"`
	Height     int           `json:"height"`
	Languages  []string      `json:"languages"`
	Partial    bool          `json:"partial"` //The time limit cut the reading short
	Duration   time.Duration `json:"-"`
}

// Line is one line of text
type Line struct {
	Text       string  `json:"text"`
	Confidence float64 `json:"confidence"`
	Box        Box     `json:"box"`
	Block      int     `json:"block"`
	Words      []Word  `json:"words"`
}

// Word is one word (or a run of Chinese / Japanese characters)
type Word struct {
	Text       string  `json:"text"`
	Confidence float64 `json:"confidence"`
	Box        Box     `json:"box"`
}

// Box is a rectangle in pixels
type Box struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

// Recognize reads the text in img, which must be upright
func (e *Engine) Recognize(ctx context.Context, img image.Image, opt RecognizeOptions) (*Result, error) {
	start := time.Now()
	langs, err := e.resolveLanguages(opt.Languages)
	if err != nil {
		return nil, err
	}
	mode, ok := pageModes[opt.Mode]
	if opt.Mode == "" {
		mode, ok = pageModes["auto"], true
	}
	if !ok {
		return nil, fmt.Errorf("unknown page mode %q", opt.Mode)
	}
	timeout := opt.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	if timeout > maxTimeout {
		timeout = maxTimeout
	}
	maxSide := opt.MaxSide
	if maxSide <= 0 {
		maxSide = defaultMaxSide
	}

	page, err := preparePage(img, maxSide)
	if err != nil {
		return nil, err
	}

	//Tesseract stops itself at the time limit and returns what it read; the
	//context is the hard stop behind it
	ctx, cancel := context.WithTimeout(ctx, timeout+30*time.Second)
	defer cancel()
	w, err := e.acquire(ctx, strings.Join(langs, "+"))
	if err != nil {
		return nil, err
	}
	healthy := false
	defer func() { e.release(w, healthy) }()

	tsv, partial, err := w.recognize(ctx, page, mode, timeout)
	if err != nil {
		return nil, err
	}
	healthy = true

	result := parseTSV(tsv, page.scale, opt.MinConfidence)
	b := img.Bounds()
	result.Width, result.Height = b.Dx(), b.Dy()
	result.Languages = langs
	result.Partial = partial
	result.Duration = time.Since(start)
	return result, nil
}

// resolveLanguages checks the requested models; "eng+chi_tra" works too
func (e *Engine) resolveLanguages(requested []string) ([]string, error) {
	if len(requested) == 0 {
		requested = []string{"eng"}
	}
	langs := []string{}
	seen := map[string]bool{}
	for _, item := range requested {
		for _, code := range strings.Split(item, "+") {
			code = strings.TrimSpace(code)
			if code == "" || seen[code] {
				continue
			}
			if !ValidLanguageCode(code) {
				return nil, fmt.Errorf("%w: %q", ErrUnknownLanguage, code)
			}
			if !e.HasLanguage(code) {
				return nil, fmt.Errorf("%w: %s", ErrNotInstalled, code)
			}
			seen[code] = true
			langs = append(langs, code)
		}
	}
	if len(langs) == 0 {
		return nil, ErrNoLanguage
	}
	if len(langs) > 6 {
		return nil, errors.New("too many languages at once (6 at most)")
	}
	return langs, nil
}

/*
	Workers
*/

// acquire returns a worker with the models of langs loaded
func (e *Engine) acquire(ctx context.Context, langs string) (*worker, error) {
	select {
	case e.tokens <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	w, err := e.workerFor(ctx, langs)
	if err != nil {
		<-e.tokens
		return nil, err
	}
	return w, nil
}

func (e *Engine) workerFor(ctx context.Context, langs string) (*worker, error) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return nil, ErrClosed
	}
	e.lastUse = time.Now()
	if err := e.startRuntime(ctx); err != nil {
		e.mu.Unlock()
		return nil, err
	}
	//An idle worker with these languages, else any idle worker
	var w *worker
	for i, candidate := range e.idle {
		if candidate.langs == langs {
			w = candidate
			e.idle = append(e.idle[:i], e.idle[i+1:]...)
			break
		}
	}
	if w == nil && len(e.idle) > 0 {
		w = e.idle[len(e.idle)-1]
		e.idle = e.idle[:len(e.idle)-1]
	}
	rt, compiled := e.rt, e.compiled
	e.nextID++
	id := e.nextID
	e.mu.Unlock()

	if w == nil {
		var err error
		w, err = newWorker(ctx, rt, compiled, modelFS{e: e}, id)
		if err != nil {
			return nil, err
		}
	}
	if w.langs != langs {
		if err := w.load(ctx, langs); err != nil {
			w.close(ctx)
			return nil, err
		}
	}
	return w, nil
}

// release gives a worker back; a failed or bloated one is freed
func (e *Engine) release(w *worker, healthy bool) {
	keep := healthy && w.memorySize() < recycleMemory
	e.mu.Lock()
	if e.closed {
		keep = false
	}
	if keep {
		w.idleSince = time.Now()
		e.idle = append(e.idle, w)
	}
	e.scheduleSweep()
	e.mu.Unlock()
	if !keep {
		w.close(context.Background())
	}
	<-e.tokens
}

// startRuntime compiles the engine once; e.mu is held
func (e *Engine) startRuntime(ctx context.Context) error {
	if e.rt != nil {
		return nil
	}
	wasm, err := gunzip(engineWasm)
	if err != nil {
		return fmt.Errorf("ocr engine damaged: %w", err)
	}
	cfg := wazero.NewRuntimeConfig().
		WithCloseOnContextDone(true).
		WithMemoryLimitPages(memoryLimitPages)
	if e.opt.CacheDir != "" {
		if e.cache == nil {
			if cache, err := wazero.NewCompilationCacheWithDir(e.opt.CacheDir); err == nil {
				e.cache = cache
			}
		}
		if e.cache != nil {
			cfg = cfg.WithCompilationCache(e.cache)
		}
	}
	//Compiling must not be cut short by the caller's deadline
	rt := wazero.NewRuntimeWithConfig(context.Background(), cfg)
	if _, err := wasi_snapshot_preview1.Instantiate(context.Background(), rt); err != nil {
		rt.Close(context.Background())
		return err
	}
	compiled, err := rt.CompileModule(context.Background(), wasm)
	if err != nil {
		rt.Close(context.Background())
		return fmt.Errorf("ocr engine failed to compile: %w", err)
	}
	e.rt, e.compiled = rt, compiled
	return nil
}

// scheduleSweep frees idle workers later; e.mu is held
func (e *Engine) scheduleSweep() {
	if e.sweep != nil {
		e.sweep.Stop()
	}
	e.sweep = time.AfterFunc(e.opt.IdleTime, e.sweepIdle)
}

// sweepIdle frees workers idle for IdleTime, and the compiled engine once
// nothing has been read for five times that
func (e *Engine) sweepIdle() {
	now := time.Now()
	e.mu.Lock()
	keep := e.idle[:0]
	free := []*worker{}
	for _, w := range e.idle {
		if now.Sub(w.idleSince) >= e.opt.IdleTime {
			free = append(free, w)
		} else {
			keep = append(keep, w)
		}
	}
	e.idle = keep
	var rt wazero.Runtime
	busy := len(e.tokens) > 0
	if len(e.idle) == 0 && !busy && e.rt != nil && now.Sub(e.lastUse) >= 5*e.opt.IdleTime {
		rt = e.rt
		e.rt, e.compiled = nil, nil
	}
	if len(e.idle) > 0 || (e.rt != nil && !busy) {
		e.scheduleSweep()
	}
	e.mu.Unlock()

	ctx := context.Background()
	for _, w := range free {
		w.close(ctx)
	}
	if rt != nil {
		rt.Close(ctx)
		e.dropModels()
	}
}

// languagesChanged frees idle workers, whose models may be outdated
func (e *Engine) languagesChanged() {
	e.mu.Lock()
	idle := e.idle
	e.idle = nil
	e.mu.Unlock()
	for _, w := range idle {
		w.close(context.Background())
	}
}

func gunzip(data []byte) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	return io.ReadAll(zr)
}
