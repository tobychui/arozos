package ocr

import (
	"image"
	"image/color"
	"math"
	"math/rand"
	"testing"
)

// noisyGray is a w x h picture of a horizontal gradient from lo to hi with
// uniform noise of +-amp gray levels on it
func noisyGray(w, h int, lo, hi float64, amp int) *image.Gray {
	r := rand.New(rand.NewSource(7))
	g := image.NewGray(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			v := lo + (hi-lo)*float64(x)/float64(w)
			if amp > 0 {
				v += float64(r.Intn(2*amp+1) - amp)
			}
			g.Pix[y*g.Stride+x] = clamp8(int(math.Round(v)))
		}
	}
	return g
}

func TestPreparePageScale(t *testing.T) {
	tests := []struct {
		name          string
		w, h, maxSide int
		wantW, wantH  int
	}{
		{"large photo shrinks to max side", 4000, 3000, 2400, 2400, 1800},
		{"tall screenshot shrinks", 1170, 2532, 2400, 1109, 2400},
		{"medium kept", 1600, 1200, 2400, 1600, 1200},
		{"small enlarged to 1600", 800, 400, 2400, 1600, 800},
		{"tiny enlarged at most twice", 300, 100, 2400, 600, 200},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			p, err := preparePage(image.NewGray(image.Rect(0, 0, tc.w, tc.h)), tc.maxSide)
			if err != nil {
				t.Fatalf("preparePage: %v", err)
			}
			if p.width != tc.wantW || p.height != tc.wantH {
				t.Errorf("page %dx%d, want %dx%d", p.width, p.height, tc.wantW, tc.wantH)
			}
			if got := float64(tc.w) * p.scale; got < float64(tc.wantW)-0.5 || got > float64(tc.wantW)+0.5 {
				t.Errorf("scale %.4f does not map %d to %d", p.scale, tc.w, tc.wantW)
			}
			if len(p.pix) < p.stride*p.height {
				t.Errorf("pixel buffer too short")
			}
		})
	}
	if _, err := preparePage(image.NewGray(image.Rect(0, 0, 0, 5)), 2400); err != ErrEmptyPicture {
		t.Errorf("empty picture: %v", err)
	}
}

func TestToGray(t *testing.T) {
	bounds := image.Rect(10, 20, 14, 22) //not at the origin
	colors := []color.NRGBA{
		{0, 0, 0, 255}, {255, 255, 255, 255}, {255, 0, 0, 255}, {0, 0, 0, 0},
		{0, 0, 0, 128}, {40, 200, 90, 255}, {200, 200, 200, 255}, {10, 10, 10, 255},
	}
	nrgba := image.NewNRGBA(bounds)
	rgba := image.NewRGBA(bounds)
	paletted := image.NewPaletted(bounds, color.Palette{})
	pal := color.Palette{}
	for i, c := range colors {
		x, y := bounds.Min.X+i%4, bounds.Min.Y+i/4
		nrgba.SetNRGBA(x, y, c)
		rgba.Set(x, y, c)
		pal = append(pal, c)
		paletted.Palette = pal
		paletted.SetColorIndex(x, y, uint8(i))
	}

	want := toGray(paletted) //generic path
	for name, img := range map[string]image.Image{"nrgba": nrgba, "rgba": rgba} {
		got := toGray(img)
		if got.Bounds() != image.Rect(0, 0, 4, 2) {
			t.Errorf("%s: bounds %v", name, got.Bounds())
		}
		for i := range want.Pix {
			d := int(got.Pix[i]) - int(want.Pix[i])
			if d < -2 || d > 2 {
				t.Errorf("%s: pixel %d is %d, generic path gives %d", name, i, got.Pix[i], want.Pix[i])
			}
		}
	}

	//Black is black, white and transparent are white, half transparent black is mid gray
	if want.Pix[0] != 0 || want.Pix[1] != 255 || want.Pix[3] != 255 {
		t.Errorf("black / white / transparent became %d / %d / %d", want.Pix[0], want.Pix[1], want.Pix[3])
	}
	if want.Pix[4] < 120 || want.Pix[4] > 135 {
		t.Errorf("half transparent black became %d", want.Pix[4])
	}

	//JPEG pictures: the luma plane is used as it is
	ycc := image.NewYCbCr(image.Rect(0, 0, 4, 2), image.YCbCrSubsampleRatio420)
	for i := range ycc.Y {
		ycc.Y[i] = uint8(i * 30)
	}
	g := toGray(ycc.SubImage(image.Rect(1, 0, 4, 2)))
	if g.Pix[0] != ycc.Y[1] || g.Pix[g.Stride] != ycc.Y[ycc.YStride+1] {
		t.Errorf("YCbCr sub picture luma not copied")
	}
}

func TestEstimateNoise(t *testing.T) {
	//Uniform noise of +-a has a standard deviation of about a/sqrt(3)
	tests := []struct {
		name     string
		img      *image.Gray
		min, max float64
	}{
		{"flat", noisyGray(200, 100, 128, 128, 0), 0, 0.01},
		{"gradient without noise", noisyGray(400, 100, 20, 230, 0), 0, 0.5},
		{"text on white", textPicture(t, 600, 200, 30, 20, 80, "Clean text here", "and a second line"), 0, 1},
		{"light noise", noisyGray(300, 200, 100, 180, 3), 1, 2.6},
		{"phone photo noise", noisyGray(300, 200, 60, 200, 15), 7, 10.5},
		{"too small to measure", noisyGray(2, 2, 0, 255, 50), 0, 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := estimateNoise(tc.img)
			if got < tc.min || got > tc.max {
				t.Errorf("noise %.2f, want %.2f to %.2f", got, tc.min, tc.max)
			}
		})
	}
}

func TestSmooth(t *testing.T) {
	//Flat areas keep their level, edges included
	flat := noisyGray(20, 10, 77, 77, 0)
	for i, v := range smooth(flat).Pix {
		if v != 77 {
			t.Fatalf("flat pixel %d became %d", i, v)
		}
	}

	//Noise goes down a lot
	noisy := noisyGray(300, 200, 60, 200, 15)
	before, after := estimateNoise(noisy), estimateNoise(smooth(noisy))
	if after > before/2 {
		t.Errorf("noise %.2f became %.2f, want less than half", before, after)
	}

	//A dark stroke three pixels wide stays dark in its middle
	stroke := noisyGray(30, 30, 255, 255, 0)
	for y := 0; y < 30; y++ {
		for x := 14; x < 17; x++ {
			stroke.Pix[y*stroke.Stride+x] = 0
		}
	}
	if v := smooth(stroke).Pix[15*stroke.Stride+15]; v > 40 {
		t.Errorf("middle of the stroke became %d", v)
	}
}

func TestPreparePageSmoothsOnlyNoisyPictures(t *testing.T) {
	clean := textPicture(t, 1200, 400, 30, 20, 80, "Clean text here")
	p, err := preparePage(clean, 2400)
	if err != nil {
		t.Fatalf("preparePage: %v", err)
	}
	for i := range clean.Pix {
		if p.pix[i] != clean.Pix[i] {
			t.Fatalf("clean picture changed at pixel %d", i)
		}
	}

	noisy := noisyGray(1200, 400, 60, 200, 15)
	p, err = preparePage(noisy, 2400)
	if err != nil {
		t.Fatalf("preparePage: %v", err)
	}
	g := &image.Gray{Pix: p.pix, Stride: p.stride, Rect: image.Rect(0, 0, p.width, p.height)}
	if n := estimateNoise(g); n >= noisyPicture {
		t.Errorf("noisy picture still has noise %.2f", n)
	}
}
