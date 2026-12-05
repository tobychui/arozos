package ocr

import (
	"image"
	"image/color"
	"math"

	xdraw "golang.org/x/image/draw"
)

// page is a picture made ready for the engine: 8 bit gray, scaled
type page struct {
	pix    []byte
	width  int
	height int
	stride int
	scale  float64 //page pixels per picture pixel
}

const (
	//Pictures smaller than this (longer side) are enlarged: small text, like
	//on a screenshot, reads better bigger
	smallSide    = 1000
	smallSideFit = 1600
	maxEnlarge   = 2.0

	//Pictures with more noise than this (standard deviation in gray levels)
	//are smoothed before reading. Screenshots and scans measure well under
	//1; photos taken in dim light 3 and more, enough to break the page into
	//specks that hide the text from the layout analysis.
	noisyPicture = 2.0
)

// preparePage turns img into gray and scales it: down when its longer side
// passes maxSide, up when it is small. Transparent parts become white, and
// noisy pictures are smoothed.
func preparePage(img image.Image, maxSide int) (*page, error) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, ErrEmptyPicture
	}
	gray := toGray(img)

	long := w
	if h > long {
		long = h
	}
	scale := 1.0
	if long > maxSide {
		scale = float64(maxSide) / float64(long)
	} else if long < smallSide {
		scale = math.Min(maxEnlarge, float64(smallSideFit)/float64(long))
	}
	if scale != 1 {
		nw := int(math.Round(float64(w) * scale))
		nh := int(math.Round(float64(h) * scale))
		if nw < 1 {
			nw = 1
		}
		if nh < 1 {
			nh = 1
		}
		scaled := image.NewGray(image.Rect(0, 0, nw, nh))
		interp := xdraw.Interpolator(xdraw.BiLinear)
		if scale > 1 {
			interp = xdraw.CatmullRom
		}
		interp.Scale(scaled, scaled.Bounds(), gray, gray.Bounds(), xdraw.Src, nil)
		gray = scaled
		//The real factors after rounding, so boxes map back exactly
		scale = float64(nw) / float64(w)
	}
	if estimateNoise(gray) >= noisyPicture {
		gray = smooth(gray)
	}
	return &page{
		pix:    gray.Pix,
		width:  gray.Bounds().Dx(),
		height: gray.Bounds().Dy(),
		stride: gray.Stride,
		scale:  scale,
	}, nil
}

// estimateNoise returns the standard deviation of the noise in g, in gray
// levels (J. Immerkær, "Fast Noise Variance Estimation", 1996). The mask is
// the difference of two Laplacians, so edges and gradients cancel out and
// what is left is the noise.
func estimateNoise(g *image.Gray) float64 {
	w, h := g.Rect.Dx(), g.Rect.Dy()
	if w < 3 || h < 3 {
		return 0
	}
	var sum int64
	for y := 1; y < h-1; y++ {
		up := g.Pix[(y-1)*g.Stride:]
		row := g.Pix[y*g.Stride:]
		down := g.Pix[(y+1)*g.Stride:]
		for x := 1; x < w-1; x++ {
			v := int(up[x-1]) - 2*int(up[x]) + int(up[x+1]) -
				2*int(row[x-1]) + 4*int(row[x]) - 2*int(row[x+1]) +
				int(down[x-1]) - 2*int(down[x]) + int(down[x+1])
			if v < 0 {
				v = -v
			}
			sum += int64(v)
		}
	}
	return math.Sqrt(math.Pi/2) * float64(sum) / (6 * float64(w-2) * float64(h-2))
}

// smooth blurs g with the 3x3 binomial filter (1 2 1 across and down), which
// takes the specks out of a noisy photo and keeps the strokes of letters
func smooth(g *image.Gray) *image.Gray {
	w, h := g.Rect.Dx(), g.Rect.Dy()
	across := make([]uint16, w*h)
	for y := 0; y < h; y++ {
		row := g.Pix[y*g.Stride:]
		for x := 0; x < w; x++ {
			l, r := x-1, x+1
			if l < 0 {
				l = 0
			}
			if r >= w {
				r = w - 1
			}
			across[y*w+x] = uint16(row[l]) + 2*uint16(row[x]) + uint16(row[r])
		}
	}
	out := image.NewGray(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		u, d := y-1, y+1
		if u < 0 {
			u = 0
		}
		if d >= h {
			d = h - 1
		}
		dst := out.Pix[y*out.Stride:]
		for x := 0; x < w; x++ {
			dst[x] = uint8((across[u*w+x] + 2*across[y*w+x] + across[d*w+x] + 8) / 16)
		}
	}
	return out
}

// toGray returns img as an 8 bit gray picture with its origin at 0,0
func toGray(img image.Image) *image.Gray {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	out := image.NewGray(image.Rect(0, 0, w, h))
	switch src := img.(type) {
	case *image.Gray:
		for y := 0; y < h; y++ {
			copy(out.Pix[y*out.Stride:y*out.Stride+w], src.Pix[src.PixOffset(b.Min.X, b.Min.Y+y):])
		}
	case *image.YCbCr:
		//JPEG: the luma plane already is the gray picture
		for y := 0; y < h; y++ {
			copy(out.Pix[y*out.Stride:y*out.Stride+w], src.Y[src.YOffset(b.Min.X, b.Min.Y+y):])
		}
	case *image.NRGBA:
		for y := 0; y < h; y++ {
			row := src.Pix[src.PixOffset(b.Min.X, b.Min.Y+y):]
			dst := out.Pix[y*out.Stride:]
			for x := 0; x < w; x++ {
				p := row[x*4 : x*4+4]
				dst[x] = overWhite(luma(p[0], p[1], p[2]), p[3])
			}
		}
	case *image.RGBA:
		for y := 0; y < h; y++ {
			row := src.Pix[src.PixOffset(b.Min.X, b.Min.Y+y):]
			dst := out.Pix[y*out.Stride:]
			for x := 0; x < w; x++ {
				p := row[x*4 : x*4+4]
				//Premultiplied: add the white showing through
				dst[x] = clamp8(int(luma(p[0], p[1], p[2])) + 255 - int(p[3]))
			}
		}
	default:
		for y := 0; y < h; y++ {
			dst := out.Pix[y*out.Stride:]
			for x := 0; x < w; x++ {
				c := color.NRGBAModel.Convert(img.At(b.Min.X+x, b.Min.Y+y)).(color.NRGBA)
				dst[x] = overWhite(luma(c.R, c.G, c.B), c.A)
			}
		}
	}
	return out
}

// luma is the Rec. 601 brightness of a colour, as JPEG uses
func luma(r, g, b uint8) uint8 {
	return uint8((19595*uint32(r) + 38470*uint32(g) + 7471*uint32(b) + 1<<15) >> 16)
}

// overWhite puts a gray value with alpha a on white
func overWhite(v uint8, a uint8) uint8 {
	return uint8((uint32(v)*uint32(a) + 255*(255-uint32(a)) + 127) / 255)
}

func clamp8(v int) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v)
}
