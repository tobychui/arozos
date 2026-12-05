package ocr

import (
	"strconv"
	"strings"
	"testing"
)

// tsvWord is one level 5 row of Tesseract's TSV
func tsvWord(block, par, line, word, x, y, w, h int, conf string, text string) string {
	cols := []string{"5", "1"}
	for _, v := range []int{block, par, line, word, x, y, w, h} {
		cols = append(cols, strconv.Itoa(v))
	}
	cols = append(cols, conf, text)
	return strings.Join(cols, "\t")
}

func TestParseTSV(t *testing.T) {
	header := "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"
	tests := []struct {
		name      string
		rows      []string
		scale     float64
		minConf   float64
		wantText  string
		wantLines int
	}{
		{
			name:     "words joined with spaces, lines with newlines",
			rows:     []string{header, "4\t1\t1\t1\t1\t0\t0\t0\t10\t10\t-1\t", tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "95", "Hello"), tsvWord(1, 1, 1, 2, 20, 0, 10, 10, "91", "world"), tsvWord(1, 1, 2, 1, 0, 20, 10, 10, "90", "again")},
			scale:    1,
			wantText: "Hello world\nagain", wantLines: 2,
		},
		{
			name:     "blocks separated by a blank line",
			rows:     []string{tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "95", "Top"), tsvWord(2, 1, 1, 1, 0, 50, 10, 10, "95", "Bottom")},
			scale:    1,
			wantText: "Top\n\nBottom", wantLines: 2,
		},
		{
			name:     "no spaces between Chinese and Japanese runs",
			rows:     []string{tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "90", "台北"), tsvWord(1, 1, 1, 2, 10, 0, 10, 10, "88", "車站"), tsvWord(1, 1, 1, 3, 20, 0, 10, 10, "88", "MRT"), tsvWord(1, 1, 1, 4, 30, 0, 10, 10, "88", "カフェ")},
			scale:    1,
			wantText: "台北車站 MRT カフェ", wantLines: 1,
		},
		{
			name:  "low confidence words dropped",
			rows:  []string{tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "95", "keep"), tsvWord(1, 1, 1, 2, 20, 0, 10, 10, "30.5", "drop")},
			scale: 1, minConf: 50,
			wantText: "keep", wantLines: 1,
		},
		{
			name:     "punctuation noise dropped unless confident",
			rows:     []string{tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "40", "|"), tsvWord(1, 1, 1, 2, 20, 0, 10, 10, "95", "word"), tsvWord(1, 1, 1, 3, 40, 0, 10, 10, "96", "&")},
			scale:    1,
			wantText: "word &", wantLines: 1,
		},
		{
			name:     "line of noise disappears",
			rows:     []string{tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "20", "~"), tsvWord(1, 1, 2, 1, 0, 20, 10, 10, "90", "real")},
			scale:    1,
			wantText: "real", wantLines: 1,
		},
		{
			name:     "broken rows ignored",
			rows:     []string{"5\t1\tx\t1\t1\t1\t0\t0\t1\t1\t90\tbad", "5\t1\t1", tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "nan?", "noconf"), tsvWord(1, 1, 1, 1, 0, 0, 10, 10, "90", "fine")},
			scale:    1,
			wantText: "fine", wantLines: 1,
		},
		{
			name:     "empty",
			rows:     []string{header},
			scale:    1,
			wantText: "", wantLines: 0,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			res := parseTSV(strings.Join(tc.rows, "\n")+"\n", tc.scale, tc.minConf)
			if res.Text != tc.wantText {
				t.Errorf("text %q, want %q", res.Text, tc.wantText)
			}
			if len(res.Lines) != tc.wantLines {
				t.Errorf("%d lines, want %d", len(res.Lines), tc.wantLines)
			}
		})
	}
}

func TestParseTSVBoxesAndConfidence(t *testing.T) {
	tsv := tsvWord(1, 1, 1, 1, 100, 50, 40, 20, "90", "one") + "\n" + tsvWord(1, 1, 1, 2, 160, 48, 60, 24, "80", "two")
	res := parseTSV(tsv, 0.5, 0)
	if len(res.Lines) != 1 {
		t.Fatalf("got %d lines", len(res.Lines))
	}
	line := res.Lines[0]
	if got := line.Words[0].Box; got != (Box{X: 200, Y: 100, W: 80, H: 40}) {
		t.Errorf("first word box %+v, want scaled by 2", got)
	}
	want := Box{X: 200, Y: 96, W: 240, H: 48}
	if line.Box != want {
		t.Errorf("line box %+v, want %+v", line.Box, want)
	}
	if line.Confidence != 85 || res.Confidence != 85 {
		t.Errorf("confidence line %.1f result %.1f, want 85", line.Confidence, res.Confidence)
	}
}

func TestJoinWords(t *testing.T) {
	tests := []struct {
		words []string
		want  string
	}{
		{[]string{"a", "b"}, "a b"},
		{[]string{"東京", "タワー"}, "東京タワー"},
		{[]string{"價格", "100", "元"}, "價格 100 元"},
		{[]string{"「你好」", "世界"}, "「你好」世界"},
		{[]string{"서울", "역"}, "서울 역"},
		{[]string{"ラーメン"}, "ラーメン"},
	}
	for _, tc := range tests {
		words := []Word{}
		for _, w := range tc.words {
			words = append(words, Word{Text: w})
		}
		if got := joinWords(words); got != tc.want {
			t.Errorf("joinWords(%q) = %q, want %q", tc.words, got, tc.want)
		}
	}
}
