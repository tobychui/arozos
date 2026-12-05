package ocr

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// worker is one instance of the WebAssembly engine (scripts/tesseract/shim.cpp has the
// functions it calls). It is used by one goroutine at a time.
type worker struct {
	mod       api.Module
	fn        map[string]api.Function
	langs     string //models loaded, "eng+chi_tra"
	stderr    *tailBuffer
	idleSince time.Time
}

var workerExports = []string{"ocr_alloc", "ocr_free", "ocr_init", "ocr_set_variable", "ocr_recognize", "ocr_result", "ocr_result_len", "ocr_clear", "ocr_end"}

// engineVariables are the Tesseract parameters set after the models load.
// Sauvola thresholding decides black and white from the neighbourhood of
// each pixel instead of one level for the whole page, which keeps signs
// and labels in photos with uneven light and backgrounds readable.
var engineVariables = [][2]string{
	{"thresholding_method", "2"},
}

func newWorker(ctx context.Context, rt wazero.Runtime, compiled wazero.CompiledModule, models fs.FS, id int) (*worker, error) {
	if rt == nil || compiled == nil {
		return nil, ErrClosed
	}
	w := &worker{fn: map[string]api.Function{}, stderr: &tailBuffer{max: 4096}}
	cfg := wazero.NewModuleConfig().
		WithName(fmt.Sprintf("tesseract-%d", id)).
		WithStartFunctions("_initialize").
		WithStderr(w.stderr).
		WithStdout(w.stderr).
		WithFSConfig(wazero.NewFSConfig().WithFSMount(models, "/tessdata"))
	mod, err := rt.InstantiateModule(ctx, compiled, cfg)
	if err != nil {
		return nil, fmt.Errorf("ocr engine failed to start: %w", err)
	}
	w.mod = mod
	for _, name := range workerExports {
		f := mod.ExportedFunction(name)
		if f == nil {
			mod.Close(ctx)
			return nil, fmt.Errorf("ocr engine lacks %s", name)
		}
		w.fn[name] = f
	}
	return w, nil
}

// call runs an exported function and returns its first result
func (w *worker) call(ctx context.Context, name string, args ...uint64) (uint64, error) {
	res, err := w.fn[name].Call(ctx, args...)
	if err != nil {
		return 0, w.failure(err)
	}
	if len(res) == 0 {
		return 0, nil
	}
	return res[0], nil
}

// failure turns a trap or a stop into an error with the engine's last words
func (w *worker) failure(err error) error {
	if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "context deadline exceeded") {
		return errors.New("ocr took too long")
	}
	if msg := w.stderr.lastLine(); msg != "" {
		return fmt.Errorf("ocr engine failed: %s", msg)
	}
	return fmt.Errorf("ocr engine failed: %w", err)
}

// cString copies s into the instance; free it with ocr_free
func (w *worker) cString(ctx context.Context, s string) (uint32, error) {
	ptr, err := w.call(ctx, "ocr_alloc", uint64(len(s)+1))
	if err != nil {
		return 0, err
	}
	if ptr == 0 || !w.mod.Memory().Write(uint32(ptr), append([]byte(s), 0)) {
		return 0, errors.New("ocr engine out of memory")
	}
	return uint32(ptr), nil
}

func (w *worker) free(ctx context.Context, ptr uint32) {
	if ptr != 0 {
		w.call(ctx, "ocr_free", uint64(ptr))
	}
}

// load reads the models of langs ("eng+chi_tra")
func (w *worker) load(ctx context.Context, langs string) error {
	w.langs = ""
	dataPath, err := w.cString(ctx, "/tessdata/")
	if err != nil {
		return err
	}
	defer w.free(ctx, dataPath)
	langPtr, err := w.cString(ctx, langs)
	if err != nil {
		return err
	}
	defer w.free(ctx, langPtr)
	w.stderr.reset()
	rc, err := w.call(ctx, "ocr_init", uint64(dataPath), uint64(langPtr))
	if err != nil {
		return err
	}
	if int32(rc) != 0 {
		if msg := w.stderr.lastLine(); msg != "" {
			return fmt.Errorf("could not load languages %s: %s", langs, msg)
		}
		return fmt.Errorf("could not load languages %s", langs)
	}
	for _, kv := range engineVariables {
		if err := w.setVariable(ctx, kv[0], kv[1]); err != nil {
			return err
		}
	}
	w.langs = langs
	return nil
}

// setVariable sets a Tesseract parameter of the loaded engine
func (w *worker) setVariable(ctx context.Context, name, value string) error {
	namePtr, err := w.cString(ctx, name)
	if err != nil {
		return err
	}
	defer w.free(ctx, namePtr)
	valuePtr, err := w.cString(ctx, value)
	if err != nil {
		return err
	}
	defer w.free(ctx, valuePtr)
	ok, err := w.call(ctx, "ocr_set_variable", uint64(namePtr), uint64(valuePtr))
	if err != nil {
		return err
	}
	if int32(ok) != 1 {
		return fmt.Errorf("ocr engine refused %s=%s", name, value)
	}
	return nil
}

// recognize reads a page and returns Tesseract's TSV and whether the time
// limit cut it short
func (w *worker) recognize(ctx context.Context, p *page, mode int32, timeout time.Duration) (string, bool, error) {
	size := uint64(len(p.pix))
	if size == 0 {
		return "", false, ErrEmptyPicture
	}
	ptr, err := w.call(ctx, "ocr_alloc", size)
	if err != nil {
		return "", false, err
	}
	if ptr == 0 || !w.mod.Memory().Write(uint32(ptr), p.pix) {
		return "", false, errors.New("ocr engine out of memory: picture too large")
	}
	defer w.free(ctx, uint32(ptr))

	w.stderr.reset()
	rc, err := w.call(ctx, "ocr_recognize", ptr, uint64(p.width), uint64(p.height), 1,
		uint64(p.stride), uint64(mode), uint64(timeout.Milliseconds()))
	if err != nil {
		return "", false, err
	}
	switch int32(rc) {
	case 0, 1:
	default:
		return "", false, fmt.Errorf("ocr failed (%d) %s", int32(rc), w.stderr.lastLine())
	}

	resPtr, err := w.call(ctx, "ocr_result")
	if err != nil {
		return "", false, err
	}
	resLen, err := w.call(ctx, "ocr_result_len")
	if err != nil {
		return "", false, err
	}
	data, ok := w.mod.Memory().Read(uint32(resPtr), uint32(resLen))
	if !ok {
		return "", false, errors.New("ocr engine returned a broken result")
	}
	tsv := string(data) //copies out of the instance memory
	if _, err := w.call(ctx, "ocr_clear"); err != nil {
		return "", false, err
	}
	return tsv, int32(rc) == 1, nil
}

// memorySize is the instance memory in bytes
func (w *worker) memorySize() uint64 {
	if w.mod == nil || w.mod.Memory() == nil {
		return 0
	}
	return uint64(w.mod.Memory().Size())
}

func (w *worker) close(ctx context.Context) {
	if w.mod != nil {
		w.mod.Close(ctx)
		w.mod = nil
	}
}

// tailBuffer keeps the last bytes Tesseract wrote to stderr, for errors
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = t.buf[len(t.buf)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) reset() {
	t.mu.Lock()
	t.buf = t.buf[:0]
	t.mu.Unlock()
}

// lastLine is the last line that is not routine progress talk
func (t *tailBuffer) lastLine() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines := strings.Split(strings.TrimSpace(string(t.buf)), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || strings.HasPrefix(line, "Estimating resolution") || strings.HasPrefix(line, "Detected ") {
			continue
		}
		return line
	}
	return ""
}
