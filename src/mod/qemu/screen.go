package qemu

/*
	screen.go

	Screen previews. QEMU's screendump writes PNG on 7.1 and newer and PPM
	before that; both are decoded here, scaled down and encoded as PNG.
*/

import (
	"bufio"
	"bytes"
	"errors"
	"image"
	"image/png"
	"io"
	"strconv"

	"golang.org/x/image/draw"
)

// decodePPM reads a binary (P6) PPM image with 8-bit samples.
func decodePPM(r io.Reader) (image.Image, error) {
	br := bufio.NewReader(r)
	var header [3]int // width, height, maxval
	magic, err := ppmToken(br)
	if err != nil || magic != "P6" {
		return nil, errors.New("not a P6 PPM image")
	}
	for i := 0; i < 3; i++ {
		tok, err := ppmToken(br)
		if err != nil {
			return nil, errors.New("truncated PPM header")
		}
		header[i], err = strconv.Atoi(tok)
		if err != nil || header[i] <= 0 {
			return nil, errors.New("bad PPM header")
		}
	}
	w, h, maxval := header[0], header[1], header[2]
	if maxval > 255 {
		return nil, errors.New("16-bit PPM is not supported")
	}
	if w > 16384 || h > 16384 {
		return nil, errors.New("PPM image too large")
	}
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	row := make([]byte, w*3)
	for y := 0; y < h; y++ {
		if _, err := io.ReadFull(br, row); err != nil {
			return nil, errors.New("truncated PPM data")
		}
		for x := 0; x < w; x++ {
			o := img.PixOffset(x, y)
			img.Pix[o], img.Pix[o+1], img.Pix[o+2], img.Pix[o+3] = row[x*3], row[x*3+1], row[x*3+2], 255
		}
	}
	return img, nil
}

// ppmToken reads one whitespace separated header token, skipping comments.
// The single whitespace byte after the last header field is consumed.
func ppmToken(br *bufio.Reader) (string, error) {
	var tok []byte
	for {
		b, err := br.ReadByte()
		if err != nil {
			if len(tok) > 0 {
				return string(tok), nil
			}
			return "", err
		}
		switch {
		case b == '#' && len(tok) == 0:
			if _, err := br.ReadString('\n'); err != nil {
				return "", err
			}
		case b == ' ' || b == '\t' || b == '\n' || b == '\r':
			if len(tok) > 0 {
				return string(tok), nil
			}
		default:
			tok = append(tok, b)
			if len(tok) > 16 {
				return "", errors.New("bad PPM header")
			}
		}
	}
}

// encodePreview decodes a screendump (PNG or PPM), scales it to at most
// width pixels wide and returns PNG bytes.
func encodePreview(data []byte, width int) ([]byte, error) {
	var img image.Image
	var err error
	if bytes.HasPrefix(data, []byte("\x89PNG")) {
		img, err = png.Decode(bytes.NewReader(data))
	} else {
		img, err = decodePPM(bytes.NewReader(data))
	}
	if err != nil {
		return nil, err
	}
	b := img.Bounds()
	if width > 0 && b.Dx() > width {
		h := b.Dy() * width / b.Dx()
		if h < 1 {
			h = 1
		}
		dst := image.NewRGBA(image.Rect(0, 0, width, h))
		draw.ApproxBiLinear.Scale(dst, dst.Bounds(), img, b, draw.Src, nil)
		img = dst
	}
	var out bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&out, img); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
