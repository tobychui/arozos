package ocr

import (
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

// textPicture draws lines of black text on white, size pt, starting at x, y
func textPicture(t *testing.T, w, h int, size float64, x, y int, lines ...string) *image.Gray {
	t.Helper()
	f, err := opentype.Parse(goregular.TTF)
	if err != nil {
		t.Fatalf("font: %v", err)
	}
	face, err := opentype.NewFace(f, &opentype.FaceOptions{Size: size, DPI: 72})
	if err != nil {
		t.Fatalf("face: %v", err)
	}
	img := image.NewGray(image.Rect(0, 0, w, h))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	d := &font.Drawer{Dst: img, Src: image.Black, Face: face}
	for i, line := range lines {
		d.Dot = fixed.P(x, y+int(float64(i)*size*1.6))
		d.DrawString(line)
	}
	return img
}

func newTestEngine(t *testing.T) *Engine {
	t.Helper()
	e := NewEngine(Options{DataDir: t.TempDir(), Workers: 2})
	t.Cleanup(e.Close)
	return e
}

func TestRecognizeEnglish(t *testing.T) {
	e := newTestEngine(t)
	img := textPicture(t, 1000, 260, 40, 30, 80, "Hello ArozOS, find 2026 text!", "Second line of words")
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{Languages: []string{"eng"}})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	for _, want := range []string{"Hello", "ArozOS", "2026", "Second line of words"} {
		if !strings.Contains(res.Text, want) {
			t.Errorf("text %q lacks %q", res.Text, want)
		}
	}
	if len(res.Lines) != 2 {
		t.Fatalf("got %d lines, want 2: %+v", len(res.Lines), res.Lines)
	}
	if res.Confidence < 70 {
		t.Errorf("confidence %.1f, want at least 70", res.Confidence)
	}
	if res.Width != 1000 || res.Height != 260 {
		t.Errorf("size %dx%d, want 1000x260", res.Width, res.Height)
	}
	if res.Partial {
		t.Errorf("reading marked partial")
	}
}

func TestRecognizeBoxesInPictureCoordinates(t *testing.T) {
	e := newTestEngine(t)
	//3600 px wide: read at 2400 (scale 2/3), boxes must come back in 3600 px
	img := textPicture(t, 3600, 600, 120, 200, 300, "Coordinates")
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if len(res.Lines) == 0 || len(res.Lines[0].Words) == 0 {
		t.Fatalf("nothing read: %+v", res)
	}
	box := res.Lines[0].Words[0].Box
	if box.X < 170 || box.X > 230 {
		t.Errorf("word starts at x=%d, want about 200", box.X)
	}
	if box.Y+box.H < 280 || box.Y+box.H > 320 {
		t.Errorf("word bottom at y=%d, want about 300", box.Y+box.H)
	}
	if box.W < 500 {
		t.Errorf("word width %d, too small for 3600 px coordinates", box.W)
	}
}

func TestRecognizeTransparentBackground(t *testing.T) {
	e := newTestEngine(t)
	src := textPicture(t, 900, 160, 40, 30, 90, "Transparent sticker")
	//Black text on a fully transparent background
	img := image.NewNRGBA(src.Bounds())
	for i, v := range src.Pix {
		img.Pix[i*4+3] = 255 - v
	}
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if !strings.Contains(res.Text, "Transparent sticker") {
		t.Errorf("text %q, want it to hold %q", res.Text, "Transparent sticker")
	}
}

func TestRecognizeBlankPicture(t *testing.T) {
	e := newTestEngine(t)
	img := image.NewGray(image.Rect(0, 0, 400, 300))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{Mode: "sparse"})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if res.Text != "" || len(res.Lines) != 0 {
		t.Errorf("blank picture gave %q", res.Text)
	}
}

func TestRecognizeRejectsBadOptions(t *testing.T) {
	e := newTestEngine(t)
	img := textPicture(t, 200, 80, 20, 10, 40, "x")
	tests := []struct {
		name string
		opt  RecognizeOptions
		want error
	}{
		{"unknown code", RecognizeOptions{Languages: []string{"../eng"}}, ErrUnknownLanguage},
		{"not installed", RecognizeOptions{Languages: []string{"fra"}}, ErrNotInstalled},
		{"plus syntax checked too", RecognizeOptions{Languages: []string{"eng+kor"}}, ErrNotInstalled},
		{"empty list item", RecognizeOptions{Languages: []string{"+"}}, ErrNoLanguage},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := e.Recognize(context.Background(), img, tc.opt)
			if !errors.Is(err, tc.want) {
				t.Errorf("got %v, want %v", err, tc.want)
			}
		})
	}
	if _, err := e.Recognize(context.Background(), img, RecognizeOptions{Mode: "diagonal"}); err == nil {
		t.Errorf("unknown page mode accepted")
	}
	if _, err := e.Recognize(context.Background(), image.NewGray(image.Rect(0, 0, 0, 0)), RecognizeOptions{}); !errors.Is(err, ErrEmptyPicture) {
		t.Errorf("empty picture: got %v", err)
	}
}

func TestRecognizeSeveralLanguages(t *testing.T) {
	e := newTestEngine(t)
	img := textPicture(t, 900, 160, 40, 30, 90, "Guten Morgen Welt")
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{Languages: []string{"eng+deu", "deu"}})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if strings.Join(res.Languages, "+") != "eng+deu" {
		t.Errorf("languages %v, want [eng deu]", res.Languages)
	}
	if !strings.Contains(res.Text, "Guten Morgen") {
		t.Errorf("text %q", res.Text)
	}
}

func TestRecognizeConcurrently(t *testing.T) {
	e := newTestEngine(t)
	words := []string{"Apple", "Banana", "Cherry", "Durian", "Elderberry", "Figs"}
	var wg sync.WaitGroup
	errs := make(chan error, len(words))
	for _, word := range words {
		wg.Add(1)
		go func(word string) {
			defer wg.Done()
			img := textPicture(t, 700, 140, 48, 40, 90, word)
			res, err := e.Recognize(context.Background(), img, RecognizeOptions{Mode: "line"})
			if err != nil {
				errs <- err
				return
			}
			if !strings.Contains(res.Text, word) {
				errs <- errors.New("read " + res.Text + ", want " + word)
			}
		}(word)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	e.mu.Lock()
	idle := len(e.idle)
	e.mu.Unlock()
	if idle > 2 {
		t.Errorf("%d idle workers, more than the 2 allowed", idle)
	}
}

func TestIdleWorkersAreFreed(t *testing.T) {
	e := NewEngine(Options{Workers: 1, IdleTime: 50 * time.Millisecond})
	defer e.Close()
	img := textPicture(t, 500, 120, 40, 20, 70, "Sleepy")
	if _, err := e.Recognize(context.Background(), img, RecognizeOptions{}); err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		e.mu.Lock()
		freed := len(e.idle) == 0 && e.rt == nil
		e.mu.Unlock()
		if freed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("idle worker and engine not freed")
		}
		time.Sleep(20 * time.Millisecond)
	}
	//And it starts again on demand
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{})
	if err != nil {
		t.Fatalf("Recognize after sweep: %v", err)
	}
	if !strings.Contains(res.Text, "Sleepy") {
		t.Errorf("text %q", res.Text)
	}
}

func TestClosedEngineRefuses(t *testing.T) {
	e := NewEngine(Options{})
	e.Close()
	img := textPicture(t, 300, 80, 20, 10, 40, "closed")
	if _, err := e.Recognize(context.Background(), img, RecognizeOptions{}); !errors.Is(err, ErrClosed) {
		t.Errorf("got %v, want ErrClosed", err)
	}
}

func TestCancelledContext(t *testing.T) {
	e := NewEngine(Options{Workers: 1})
	defer e.Close()
	//Hold the only worker slot so the reading has to wait, then cancel
	e.tokens <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	img := textPicture(t, 300, 80, 20, 10, 40, "waiting")
	_, err := e.Recognize(ctx, img, RecognizeOptions{})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v, want deadline exceeded", err)
	}
	<-e.tokens
}

func TestColorPictureReads(t *testing.T) {
	e := newTestEngine(t)
	src := textPicture(t, 900, 160, 40, 30, 90, "Blue sky text")
	//White text on a blue background
	img := image.NewRGBA(src.Bounds())
	for i, v := range src.Pix {
		ink := 255 - v
		c := color.RGBA{R: ink, G: ink, B: 160 + ink*95/255, A: 255}
		img.Pix[i*4], img.Pix[i*4+1], img.Pix[i*4+2], img.Pix[i*4+3] = c.R, c.G, c.B, c.A
	}
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if !strings.Contains(res.Text, "Blue sky text") {
		t.Errorf("text %q", res.Text)
	}
}

func TestNoisyPhotoReads(t *testing.T) {
	e := newTestEngine(t)
	//Dark text on a gray, noisy background, like a sign photographed in dim
	//light: one threshold for the whole page turns it into specks
	img := textPicture(t, 1600, 1000, 30, 100, 200, "Opening hours Monday to Friday", "Ticket office on level two")
	r := rand.New(rand.NewSource(1))
	for i, v := range img.Pix {
		if v == 255 {
			v = 190
		}
		img.Pix[i] = clamp8(int(v) + r.Intn(51) - 25)
	}
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{MinConfidence: 60})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	for _, want := range []string{"Opening hours Monday to Friday", "Ticket office on level two"} {
		if !strings.Contains(res.Text, want) {
			t.Errorf("text %q lacks %q", res.Text, want)
		}
	}
}

func TestUnevenLightReads(t *testing.T) {
	e := newTestEngine(t)
	//A page in a shadow: the background goes from dark gray on the left to
	//white on the right and the ink is just darker than the paper around it,
	//so no single threshold separates the two
	img := textPicture(t, 1600, 600, 36, 60, 150, "Platform four departures", "Harbour line to the airport")
	for y := 0; y < img.Rect.Dy(); y++ {
		for x := 0; x < img.Rect.Dx(); x++ {
			paper := 70 + 185*x/img.Rect.Dx()
			i := y*img.Stride + x
			ink := 255 - int(img.Pix[i])
			img.Pix[i] = clamp8(paper - ink*60/255)
		}
	}
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{MinConfidence: 60})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	for _, want := range []string{"Platform four departures", "Harbour line to the airport"} {
		if !strings.Contains(res.Text, want) {
			t.Errorf("text %q lacks %q", res.Text, want)
		}
	}
}
