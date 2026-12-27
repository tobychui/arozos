package main

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writeSources puts a small set of source files into a folder of their own.
func writeSources(t *testing.T, files map[string]string) string {
	t.Helper()
	folder := t.TempDir()
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(folder, name), []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}
	return folder
}

func TestPackIsReproducible(t *testing.T) {
	data := []byte(strings.Repeat("注音 ", 100))
	a, err := pack(data)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := pack(data)
	if !bytes.Equal(a, b) {
		t.Error("packing the same data twice gave different files")
	}
	z, err := gzip.NewReader(bytes.NewReader(a))
	if err != nil {
		t.Fatal(err)
	}
	if back, err := io.ReadAll(z); err != nil || !bytes.Equal(back, data) {
		t.Errorf("unpacked to %d bytes, %v", len(back), err)
	}
}

func TestWriteAtomically(t *testing.T) {
	target := filepath.Join(t.TempDir(), "dict", "a.gz")
	for _, text := range []string{"first", "second"} {
		if err := writeAtomically(target, []byte(text)); err != nil {
			t.Fatal(err)
		}
		if got, _ := os.ReadFile(target); string(got) != text {
			t.Errorf("got %q, want %q", got, text)
		}
	}
	if left, _ := filepath.Glob(target + ".*"); len(left) != 0 {
		t.Errorf("left behind: %v", left)
	}
}

func zhuyinSources() map[string]string {
	return map[string]string{
		"heterophony1.list": "行 ㄒㄧㄥˊ\n",
		"heterophony2.list": "行 ㄏㄤˊ\n",
		"heterophony3.list": "",
		"BPMFBase.txt": "# a comment\n行 ㄒㄧㄥˊ xing2 vu/6 big5\n行 ㄏㄤˊ hang2 c;6 big5\n行 ㄒㄧㄥˋ xing4 vu/4 big5\n" +
			"銀 ㄧㄣˊ yin2 up6 big5\n形 ㄒㄧㄥˊ xing2 vu/6 big5\n珩 ㄏㄤˊ hang2 c;6 big5\n",
		"BPMFMappings.txt": "銀行 ㄧㄣˊ ㄏㄤˊ\n銀形 ㄧㄣˊ ㄏㄤˊ\n",
		"phrase.occ":       "行 1000\n銀 100\n形 500\n銀行 400\n銀形 1\n",
		"exclusion.txt":    "行 銀行\n",
		"Postprocess.txt":  "# corrections\npromote-over-peers 銀形 ㄧㄣˊ-ㄏㄤˊ\nassert-top 銀形\n",
	}
}

func TestCompileZhuyin(t *testing.T) {
	data, summary, err := compileZhuyin(writeSources(t, zhuyinSources()))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(summary, "zhuyin: 8 words, 5 readings, 4 syllables") {
		t.Errorf("summary %q", summary)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	var syllables []string
	readings := map[string][]string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "#") {
			continue
		}
		if rest, ok := strings.CutPrefix(line, "="); ok {
			syllables = strings.Split(rest, " ")
			continue
		}
		f := strings.Split(line, "\t")
		var names []string
		for _, r := range f[0] {
			names = append(names, syllables[r-firstSyllable])
		}
		for _, w := range f[1:] {
			readings[strings.Join(names, "-")] = append(readings[strings.Join(names, "-")], w[2:])
		}
	}
	// 珩 has no count, so it comes last although 行 is not usually read so.
	for reading, want := range map[string]string{
		"ㄒㄧㄥˊ":    "行 形",
		"ㄏㄤˊ":     "行 珩",
		"ㄒㄧㄥˋ":    "行",
		"ㄧㄣˊ-ㄏㄤˊ": "銀形 銀行",
	} {
		if got := strings.Join(readings[reading], " "); got != want {
			t.Errorf("%s: %q, want %q", reading, got, want)
		}
	}
}

func TestPostprocessNamesWhatIsMissing(t *testing.T) {
	files := zhuyinSources()
	files["Postprocess.txt"] = "promote-over-peers 金行 ㄧㄣˊ-ㄏㄤˊ\n"
	if _, _, err := compileZhuyin(writeSources(t, files)); err == nil || !strings.Contains(err.Error(), "金行") {
		t.Errorf("got %v", err)
	}
}

func TestExclusionTakesTheLongerWordOff(t *testing.T) {
	folder := writeSources(t, zhuyinSources())
	_, scores, err := phraseScores(folder)
	if err != nil {
		t.Fatal(err)
	}
	// 1000 - 400 against 500
	if d := scores["行"] - scores["形"]; d < 0.079 || d > 0.080 {
		t.Errorf("行 is %.4f above 形, want log10(600/500)", d)
	}
}

func TestEncodeScore(t *testing.T) {
	for _, c := range []struct {
		score float64
		want  string
	}{{0, "!!"}, {1, "!!"}, {-scoreStep, "!\""}, {-scoreStep * scoreDigits, "\"!"}, {unknownScore, "zz"}} {
		if got := encodeScore(c.score); got != c.want {
			t.Errorf("%v: %q, want %q", c.score, got, c.want)
		}
	}
}

func TestEncodeReading(t *testing.T) {
	for reading, want := range map[string]bool{
		"きょう": true, "らーめん": true, "ゔ": true, "": false, "キョウ": false, "a": false,
		strings.Repeat("あ", maxReading): true, strings.Repeat("あ", maxReading+1): false,
	} {
		if _, ok := encodeReading(reading); ok != want {
			t.Errorf("%q: %v, want %v", reading, ok, want)
		}
	}
}

func TestSurfaceCode(t *testing.T) {
	for _, c := range []struct {
		reading, surface string
		code             byte
		text             string
	}{
		{"たべる", "たべる", 0, ""},
		{"らーめん", "ラーメン", 1, ""},
		{"たべる", "食べる", 4, "食"},
		{"きょう", "今日", 2, "今日"},
		{"る", "おる", 3, "お"},
	} {
		code, units := surfaceCode(c.reading, c.surface)
		if code != c.code || string(utf16Runes(units)) != c.text {
			t.Errorf("%s: %d %q, want %d %q", c.surface, code, string(utf16Runes(units)), c.code, c.text)
		}
	}
}

func utf16Runes(units []uint16) []rune {
	out := make([]rune, len(units))
	for i, u := range units {
		out[i] = rune(u)
	}
	return out
}

func TestJapaneseClasses(t *testing.T) {
	for features, want := range map[string]int{
		"名詞,一般,*,*,*,*,*":        classContent,
		"名詞,接尾,一般,*,*,*,*":       classSuffix,
		"名詞,数,アラビア数字,*,*,*,*":    classNumber,
		"助詞,格助詞,一般,*,*,*,が":      classFunction,
		"動詞,自立,*,*,サ変・スル,基本形,する": classSuru,
		"動詞,自立,*,*,一段,基本形,*":     classContent,
		"動詞,非自立,*,*,一段,基本形,*":    classFunction,
		"接頭詞,名詞接続,*,*,*,*,*":     classPrefix,
		"記号,句点,*,*,*,*,。":        classSymbol,
		"BOS/EOS,*,*,*,*,*,*":    classContent,
		"副詞":                     classContent,
	} {
		if got := jaClass(features); got != want {
			t.Errorf("%s: %d, want %d", features, got, want)
		}
	}
}

func TestKeepWord(t *testing.T) {
	for _, c := range []struct {
		word jaWord
		name bool
		want bool
	}{
		{jaWord{left: 1, right: 1, cost: wordLimit}, false, true},
		{jaWord{left: 1, right: 1, cost: wordLimit + 1}, false, false},
		{jaWord{left: 1, right: 2, cost: compoundLimit + 1}, false, false},
		{jaWord{left: 1, right: 1, cost: nameLimit}, true, true},
		{jaWord{left: 1, right: 1, cost: nameLimit + 1}, true, false},
	} {
		if got := keepWord(c.word, c.name); got != c.want {
			t.Errorf("%+v name %v: %v", c.word, c.name, got)
		}
	}
}

func TestQuantize(t *testing.T) {
	for cost, want := range map[int]byte{-5: 0, 0: 0, 31: 0, 32: 1, 64: 1, 1 << 20: 255} {
		if got := quantize(cost); got != want {
			t.Errorf("%d: %d, want %d", cost, got, want)
		}
	}
}

func japaneseSources() map[string]string {
	features := append([]string{"BOS/EOS,*,*,*,*,*,*"}, specialWords...)
	features = append(features, "名詞,固有名詞,人名,姓,*,*,*", "副詞,一般,*,*,*,*,*")
	ids, costs := "", ""
	for i, f := range features {
		ids += string(rune('0'+i/10)) + string(rune('0'+i%10)) + " " + f + "\n"
	}
	costs = "10\n" + strings.Repeat("640\n", 100)
	return map[string]string{
		"id.def":                       ids,
		"connection_single_column.txt": costs,
		"dictionary00.txt":             "きょう\t1\t1\t3000\t今日\nきょう\t1\t1\t2000\t京\nきょ\t1\t1\t100\tキョ\nABC\t1\t1\t100\tABC\n",
		"dictionary01.txt":             "さとう\t8\t8\t7000\t佐唐\nさとう\t8\t8\t6000\t佐藤\n",
	}
}

func TestCompileJapanese(t *testing.T) {
	data, summary, err := compileJapanese(writeSources(t, japaneseSources()))
	if err != nil {
		t.Fatal(err)
	}
	// 佐唐 is too rare a name, ABC no kana, id 9 in no word
	if !strings.HasPrefix(summary, "japanese: 4 of 6 words kept, 3 readings, 9 left and 9 right classes") {
		t.Errorf("summary %q", summary)
	}
	if string(data[:4]) != japaneseMagic {
		t.Fatalf("starts with %q", data[:4])
	}
	head := make([]int, 9)
	for i := range head {
		head[i] = int(binary.LittleEndian.Uint32(data[4+4*i:]))
	}
	keys, entries, pairs, lefts, rights, suffix, text, special := head[0], head[1], head[2], head[3], head[4], head[5], head[6], head[8]
	want := 4 + 36 + 4*special + 4*pairs + lefts + rights + lefts*rights + 3*keys + suffix + 5*entries + 2*text
	if len(data) != want {
		t.Errorf("%d bytes, the header says %d", len(data), want)
	}
	// Words with the same reading: the likelier one first
	if a, b := bytes.IndexByte(data[want-2*text:], byte('京'&0xff)), bytes.IndexByte(data[want-2*text:], byte('今'&0xff)); a < 0 || b < a {
		t.Errorf("京 at %d, 今日 at %d", a, b)
	}
}

func TestCompileJapaneseRefusesBrokenSources(t *testing.T) {
	for name, change := range map[string]func(files map[string]string){
		"no word list":     func(f map[string]string) { delete(f, "dictionary00.txt"); delete(f, "dictionary01.txt") },
		"costs missing":    func(f map[string]string) { f["connection_single_column.txt"] = "10\n640\n" },
		"id out of range":  func(f map[string]string) { f["dictionary00.txt"] = "あ\t10\t1\t1\t亜\n" },
		"class missing":    func(f map[string]string) { f["id.def"] = strings.Replace(f["id.def"], "読点", "読", 1) },
		"ids out of order": func(f map[string]string) { f["id.def"] = strings.Replace(f["id.def"], "01 ", "02 ", 1) },
	} {
		files := japaneseSources()
		change(files)
		if _, _, err := compileJapanese(writeSources(t, files)); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
}

func cangjieSources(t *testing.T) []string {
	t.Helper()
	return []string{writeSources(t, map[string]string{
		"cj3.txt":              "encode=UTF-8\nlen=6\n\n[DATA]\na      日\na      曰\nhi     么\nhi     鬼\nxhi    鬼\nhkr    呑\nzxaa   　\nzcaa   あ\nqqqqq  𪚥\n",
		"Cangjie5_TC.txt":      "標註：\n[O] 官方編碼\n漢字\t倉頡碼\t標註\n------\n日\ta\n曰\ta\n么\thi\n鬼\thui\t[O]\n𪚥\tqqqqq\n呑\thkr\n",
		"Cangjie5_special.txt": "日\ta\n曰\ta\n么\thi\n鬼\thui\n呑\thkr\n吞\tmkr\n",
	}), writeSources(t, map[string]string{
		"phrase.occ":   "鬼 1093\n日 9000\n吞 300\n么 83\n鬼日 5\n曰 0\n",
		"BPMFBase.txt": "曰 ㄩㄝ yue1 m, big5\n呑 ㄊㄨㄣ tun1 wjp utf8\n",
	})}
}

func TestCompileCangjie(t *testing.T) {
	data, summary, err := compileCangjie(cangjieSources(t))
	if err != nil {
		t.Fatal(err)
	}
	// Seven of the tables, and the eight that get a code of Windows
	if !strings.HasPrefix(summary, "cangjie: 15 characters") {
		t.Errorf("summary %q", summary)
	}
	lines := map[string]string{}
	for _, line := range strings.Split(string(data), "\n") {
		if code, rest, found := strings.Cut(line, "\t"); found {
			lines[code] = rest
		} else if strings.HasPrefix(line, "=") {
			lines["="] = line[1:]
		}
	}
	for code, want := range map[string]string{
		"=":     "日鬼吞么曰", // by count, the ones of Big5 without one last
		"a":     "日曰",    // the same in both generations
		"hi":    "么鬼\t么", // as the table has them, not by count
		"hui":   "\t鬼",   // only in the fifth
		"xhi":   "鬼\t",
		"hkr":   "吞呑\t呑", // the code of Windows, before the rarer character
		"yhhqm": "產\t",
		"zxaa":  "　\t",
		"zcaa":  "あ\t",
	} {
		if lines[code] != want {
			t.Errorf("%s: %q, want %q", code, lines[code], want)
		}
	}
	if _, found := lines["qqqqq"]; found {
		t.Error("a character computers cannot show was kept")
	}
}

func TestCompileCangjieRefuses(t *testing.T) {
	for name, change := range map[string]struct{ file, text string }{
		"no data":            {"cj3.txt", "a      日\n"},
		"no character":       {"cj3.txt", "[DATA]\na\n"},
		"two characters":     {"cj3.txt", "[DATA]\na 日月\n"},
		"long code":          {"cj3.txt", "[DATA]\nabcdef 日\n"},
		"empty table":        {"Cangjie5_TC.txt", ""},
		"code in uppercase":  {"Cangjie5_TC.txt", "日\tA\n"},
		"no list of special": {"Cangjie5_special.txt", ""},
	} {
		folders := cangjieSources(t)
		if err := os.WriteFile(filepath.Join(folders[0], change.file), []byte(change.text), 0644); err != nil {
			t.Fatal(err)
		}
		if _, _, err := compileCangjie(folders); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	if _, _, err := compileCangjie([]string{t.TempDir(), t.TempDir()}); err == nil {
		t.Error("expected an error without sources")
	}
}

func TestCompileKorean(t *testing.T) {
	folder := writeSources(t, map[string]string{"hanja.txt": "# Copyright\n\nㄷ자집:ㄷ字집:\n한:韓:나라 이름 한, 한나라 한\n한:漢:한수 한\n한:\U00020000:드문 한\n한:\uf9d6:\n" +
		"한국:寒國:\n한국:韓國:대한민국\n한국:寒國:\n강한자리:强한자리:\n가격:價格:\n두글자:二字:\n"})
	data, summary, err := compileKorean(folder)
	if err != nil {
		t.Fatal(err)
	}
	if summary != "korean: 3 readings, 5 ways to write them" {
		t.Errorf("summary %q", summary)
	}
	_, lines, _ := strings.Cut(string(data), "\n")
	want := "가격\t價格\n한\t韓나라 이름 한, 한나라 한\t漢한수 한\n한국\t韓國\t寒國\n"
	if lines != want {
		t.Errorf("got %q, want %q", lines, want)
	}
}

func TestCompileKoreanRefuses(t *testing.T) {
	for name, text := range map[string]string{
		"no words":        "# nothing\n",
		"too few fields":  "한:韓\n",
		"too many fields": "한:韓:a:b\n",
		"no reading":      ":韓:\n",
		"a tab":           "한:韓:나라\t이름\n",
	} {
		if _, _, err := compileKorean(writeSources(t, map[string]string{"hanja.txt": text})); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	if _, _, err := compileKorean(t.TempDir()); err == nil {
		t.Error("expected an error without the source")
	}
}
