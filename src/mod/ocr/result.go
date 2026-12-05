package ocr

import (
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Words with no letter or digit (stray "|", "~", ".") below this confidence
// are noise from edges and textures, which photos are full of
const noiseConfidence = 85

// parseTSV turns Tesseract's TSV (level, page, block, paragraph, line, word,
// left, top, width, height, confidence, text) into a Result. scale is the
// size of the page the engine read relative to the picture; boxes are
// mapped back to the picture.
func parseTSV(tsv string, scale float64, minConfidence float64) *Result {
	type lineKey struct{ block, par, line int }
	result := &Result{Lines: []Line{}}
	index := map[lineKey]int{}
	if scale <= 0 {
		scale = 1
	}

	for _, row := range strings.Split(tsv, "\n") {
		cols := strings.SplitN(strings.TrimRight(row, "\r"), "\t", 12)
		if len(cols) < 12 || cols[0] != "5" {
			continue //only words; the header and block / line rows are skipped
		}
		text := strings.TrimSpace(cols[11])
		if text == "" {
			continue
		}
		conf, err := strconv.ParseFloat(cols[10], 64)
		if err != nil || conf < 0 {
			continue
		}
		if conf < minConfidence || (conf < noiseConfidence && !hasLetterOrDigit(text)) {
			continue
		}
		n := make([]int, 10)
		bad := false
		for i := 0; i < 10; i++ {
			v, err := strconv.Atoi(cols[i])
			if err != nil {
				bad = true
				break
			}
			n[i] = v
		}
		if bad {
			continue
		}
		word := Word{
			Text:       text,
			Confidence: round1(conf),
			Box:        scaleBox(n[6], n[7], n[8], n[9], scale),
		}
		key := lineKey{n[2], n[3], n[4]}
		i, ok := index[key]
		if !ok {
			i = len(result.Lines)
			index[key] = i
			result.Lines = append(result.Lines, Line{Block: n[2], Box: word.Box})
		}
		result.Lines[i].Words = append(result.Lines[i].Words, word)
	}

	total, count := 0.0, 0
	var text strings.Builder
	for i := range result.Lines {
		line := &result.Lines[i]
		sum := 0.0
		for j, w := range line.Words {
			sum += w.Confidence
			if j > 0 {
				line.Box = unionBox(line.Box, w.Box)
			}
		}
		line.Text = joinWords(line.Words)
		line.Confidence = round1(sum / float64(len(line.Words)))
		total += sum
		count += len(line.Words)

		if i > 0 {
			text.WriteString("\n")
			if result.Lines[i-1].Block != line.Block {
				text.WriteString("\n")
			}
		}
		text.WriteString(line.Text)
	}
	result.Text = text.String()
	if count > 0 {
		result.Confidence = round1(total / float64(count))
	}
	return result
}

// joinWords puts spaces between words, except between Chinese / Japanese
// characters, which are written without them
func joinWords(words []Word) string {
	var b strings.Builder
	for i, w := range words {
		if i > 0 {
			prev, _ := utf8.DecodeLastRuneInString(words[i-1].Text)
			next, _ := utf8.DecodeRuneInString(w.Text)
			if !(isUnspacedScript(prev) && isUnspacedScript(next)) {
				b.WriteByte(' ')
			}
		}
		b.WriteString(w.Text)
	}
	return b.String()
}

// isUnspacedScript reports runes of scripts written without spaces between
// words: Chinese, Japanese kana and their full width punctuation
func isUnspacedScript(r rune) bool {
	return unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) ||
		(r >= 0x3000 && r <= 0x303F) || (r >= 0xFF00 && r <= 0xFFEF) || r == 0x30FC
}

func hasLetterOrDigit(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

func scaleBox(x, y, w, h int, scale float64) Box {
	return Box{
		X: int(math.Round(float64(x) / scale)),
		Y: int(math.Round(float64(y) / scale)),
		W: int(math.Round(float64(w) / scale)),
		H: int(math.Round(float64(h) / scale)),
	}
}

func unionBox(a, b Box) Box {
	x0, y0 := min(a.X, b.X), min(a.Y, b.Y)
	x1, y1 := max(a.X+a.W, b.X+b.W), max(a.Y+a.H, b.Y+b.H)
	return Box{X: x0, Y: y0, W: x1 - x0, H: y1 - y0}
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}
