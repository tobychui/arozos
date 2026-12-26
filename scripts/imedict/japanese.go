package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

// The Japanese dictionary: Mozc's word list and connection costs, cut down to
// what a browser can load. See README.md for the file format.

const (
	japaneseMagic = "AJD2"
	costStep      = 64 // costs are stored in one byte, in units of this
	maxReading    = 24 // longest reading kept, in kana

	// Rare names are most of the raw list. A name costlier than this is left
	// out; ordinary words are kept up to wordLimit.
	nameLimit = 6900
	wordLimit = 9800
	// Compounds (left and right word class differ) are mostly inflected
	// phrases the converter also finds from their parts.
	compoundLimit = 8900
)

// Word classes of the converter, stored per left id.
const (
	classContent  = 0 // starts a clause: nouns, verbs, adjectives, adverbs ...
	classFunction = 1 // joins the clause before it: particles, auxiliaries
	classSuffix   = 2 // joins the noun before it
	classPrefix   = 3 // starts a clause and holds the word after it
	classNumber   = 4 // digits, which stay together
	classSymbol   = 5 // punctuation, a clause of its own
	classSuru     = 6 // the verb する, which joins the noun before it
)

// specialWords are the classes the converter gives to what it finds in a
// sentence besides the words of the dictionary, in the order of the file.
var specialWords = []string{
	"名詞,一般,*,*,*,*,*",     // a word it does not know
	"名詞,数,アラビア数字,*,*,*,*", // digits
	"記号,読点,*,*,*,*,、",
	"記号,句点,*,*,*,*,。",
	"記号,括弧開,*,*,*,*,*",
	"記号,括弧閉,*,*,*,*,*",
	"記号,一般,*,*,*,*,*",
}

type jaWord struct {
	left, right int
	cost        int
	surface     string
}

// kanaByte is the one byte code of a kana in a reading, 0 for anything else.
func kanaByte(r rune) byte {
	switch {
	case r >= 0x3041 && r <= 0x3096:
		return byte(r - 0x3040)
	case r == 'ー':
		return 0x60
	}
	return 0
}

func encodeReading(reading string) (string, bool) {
	var out []byte
	for _, r := range reading {
		b := kanaByte(r)
		if b == 0 {
			return "", false
		}
		out = append(out, b)
	}
	return string(out), len(out) > 0 && len(out) <= maxReading
}

func toKatakana(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 0x3041 && r <= 0x3096 {
			return r + 0x60
		}
		return r
	}, s)
}

// jaClass reads the class of an id.def line ("名詞,接尾,一般,*,...").
func jaClass(features string) int {
	f := strings.SplitN(features, ",", 4)
	for len(f) < 4 {
		f = append(f, "*")
	}
	switch f[0] {
	case "助詞", "助動詞":
		return classFunction
	case "動詞", "形容詞":
		if f[1] == "接尾" || f[1] == "非自立" {
			return classFunction
		}
		if strings.Contains(features, "サ変・スル") {
			return classSuru
		}
	case "名詞":
		switch f[1] {
		case "接尾":
			return classSuffix
		case "非自立", "特殊", "接続詞的", "動詞非自立的":
			return classFunction
		case "数":
			return classNumber
		}
	case "接頭詞":
		return classPrefix
	case "記号":
		return classSymbol
	}
	return classContent
}

func isName(features string) bool {
	return strings.HasPrefix(features, "名詞,固有名詞")
}

// keepWord decides what goes into the dictionary.
func keepWord(w jaWord, name bool) bool {
	switch {
	case name:
		return w.cost <= nameLimit
	case w.left != w.right:
		return w.cost <= compoundLimit
	}
	return w.cost <= wordLimit
}

func readLines(path string, each func(line string) error) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<16), 1<<22)
	for sc.Scan() {
		if err := each(strings.TrimSuffix(sc.Text(), "\r")); err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(path), err)
		}
	}
	return sc.Err()
}

func readConnections(path string) (size int, costs []uint16, err error) {
	err = readLines(path, func(line string) error {
		v, err := strconv.Atoi(line)
		if err != nil {
			return err
		}
		if size == 0 {
			size = v
			costs = make([]uint16, 0, size*size)
			return nil
		}
		costs = append(costs, uint16(v))
		return nil
	})
	if err == nil && len(costs) != size*size {
		err = fmt.Errorf("%s: %d costs for %d ids", filepath.Base(path), len(costs), size)
	}
	return size, costs, err
}

// quantize rounds a cost to one byte.
func quantize(cost int) byte {
	return byte(min(255, (max(0, cost)+costStep/2)/costStep))
}

// surfaceCode says how a word is written: 0 as its reading, 1 as its reading
// in katakana, 2+n as text followed by the last n kana of the reading
// (食べる: 食 and 2+2).
func surfaceCode(reading, surface string) (code byte, text []uint16) {
	if surface == reading {
		return 0, nil
	}
	if surface == toKatakana(reading) {
		return 1, nil
	}
	r, s := []rune(reading), []rune(surface)
	shared := 0
	for shared < len(r) && shared < len(s)-1 && r[len(r)-1-shared] == s[len(s)-1-shared] {
		shared++
	}
	return byte(2 + shared), utf16.Encode(s[:len(s)-shared])
}

func compileJapanese(folder string) ([]byte, string, error) {
	features := []string{}
	if err := readLines(filepath.Join(folder, "id.def"), func(line string) error {
		id, rest, ok := strings.Cut(line, " ")
		if n, err := strconv.Atoi(id); !ok || err != nil || n != len(features) {
			return fmt.Errorf("unexpected line %q", line)
		}
		features = append(features, rest)
		return nil
	}); err != nil {
		return nil, "", err
	}
	size, costs, err := readConnections(filepath.Join(folder, "connection_single_column.txt"))
	if err != nil {
		return nil, "", err
	}
	if size != len(features) {
		return nil, "", fmt.Errorf("%d ids in id.def, %d in the connection costs", len(features), size)
	}

	lists, err := filepath.Glob(filepath.Join(folder, "dictionary[0-9][0-9].txt"))
	if err != nil || len(lists) == 0 {
		return nil, "", fmt.Errorf("no dictionary*.txt in %s", folder)
	}
	sort.Strings(lists)
	words := map[string][]jaWord{}
	text := map[string]string{}
	read := 0
	for _, list := range lists {
		if err := readLines(list, func(line string) error {
			f := strings.Split(line, "\t")
			if len(f) < 5 {
				return fmt.Errorf("unexpected line %q", line)
			}
			left, err1 := strconv.Atoi(f[1])
			right, err2 := strconv.Atoi(f[2])
			cost, err3 := strconv.Atoi(f[3])
			if err1 != nil || err2 != nil || err3 != nil || left < 0 || right < 0 || left >= size || right >= size {
				return fmt.Errorf("unexpected line %q", line)
			}
			read++
			key, ok := encodeReading(f[0])
			w := jaWord{left, right, cost, f[4]}
			if !ok || f[4] == "" || len(utf16.Encode([]rune(f[4]))) > 40 || !keepWord(w, isName(features[left])) {
				return nil
			}
			words[key] = append(words[key], w)
			text[key] = f[0]
			return nil
		}); err != nil {
			return nil, "", err
		}
	}
	return encodeJapanese(words, text, features, size, costs, read)
}

func encodeJapanese(words map[string][]jaWord, text map[string]string, features []string, size int, costs []uint16, read int) ([]byte, string, error) {
	// Only the ids in use, id 0 (the start and end of a sentence) first.
	leftOf, rightOf := map[int]int{0: 0}, map[int]int{0: 0}
	lefts, rights := []int{0}, []int{0}
	keys := make([]string, 0, len(words))
	entries := 0
	for key, list := range words {
		keys = append(keys, key)
		sort.SliceStable(list, func(a, b int) bool {
			if list[a].cost != list[b].cost {
				return list[a].cost < list[b].cost
			}
			if list[a].surface != list[b].surface {
				return list[a].surface < list[b].surface
			}
			return list[a].left < list[b].left
		})
		if len(list) > 255 {
			list = list[:255]
		}
		words[key] = list
		entries += len(list)
	}
	sort.Strings(keys)
	usedLeft, usedRight := map[int]bool{}, map[int]bool{}
	special := make([]int, len(specialWords))
	for i, name := range specialWords {
		for id, f := range features {
			if f == name {
				special[i] = id
			}
		}
		if special[i] == 0 {
			return nil, "", fmt.Errorf("no class %q in id.def", name)
		}
		usedLeft[special[i]], usedRight[special[i]] = true, true
	}
	for _, list := range words {
		for _, w := range list {
			usedLeft[w.left], usedRight[w.right] = true, true
		}
	}
	for id := 1; id < size; id++ {
		if usedLeft[id] {
			leftOf[id] = len(lefts)
			lefts = append(lefts, id)
		}
		if usedRight[id] {
			rightOf[id] = len(rights)
			rights = append(rights, id)
		}
	}

	type pair struct{ left, right int }
	pairOf := map[pair]int{}
	var pairs []pair
	var prefix, suffixLen, suffix, count, pairLow, pairHigh, cost, code, textLen, textLow, textHigh []byte
	previous := ""
	for _, key := range keys {
		shared := 0
		for shared < len(previous) && shared < len(key) && previous[shared] == key[shared] {
			shared++
		}
		previous = key
		prefix = append(prefix, byte(shared))
		suffixLen = append(suffixLen, byte(len(key)-shared))
		suffix = append(suffix, key[shared:]...)
		count = append(count, byte(len(words[key])))
		for _, w := range words[key] {
			p := pair{leftOf[w.left], rightOf[w.right]}
			at, ok := pairOf[p]
			if !ok {
				at = len(pairs)
				pairOf[p] = at
				pairs = append(pairs, p)
			}
			c, units := surfaceCode(text[key], w.surface)
			pairLow = append(pairLow, byte(at))
			pairHigh = append(pairHigh, byte(at>>8))
			cost = append(cost, quantize(w.cost))
			code = append(code, c)
			textLen = append(textLen, byte(len(units)))
			for _, u := range units {
				textLow = append(textLow, byte(u))
				textHigh = append(textHigh, byte(u>>8))
			}
		}
	}
	if len(pairs) > 65535 {
		return nil, "", fmt.Errorf("%d word class pairs do not fit two bytes", len(pairs))
	}

	out := []byte(japaneseMagic)
	u32 := func(v int) { out = binary.LittleEndian.AppendUint32(out, uint32(v)) }
	u16 := func(v int) { out = binary.LittleEndian.AppendUint16(out, uint16(v)) }
	u32(len(keys))
	u32(entries)
	u32(len(pairs))
	u32(len(lefts))
	u32(len(rights))
	u32(len(suffix))
	u32(len(textLow))
	u32(costStep)
	u32(len(special))
	for _, id := range special {
		u16(leftOf[id])
		u16(rightOf[id])
	}
	for _, p := range pairs {
		u16(p.left)
	}
	for _, p := range pairs {
		u16(p.right)
	}
	for _, id := range lefts {
		out = append(out, byte(jaClass(features[id])))
	}
	for _, id := range rights {
		out = append(out, byte(jaClass(features[id])))
	}
	for _, r := range rights {
		for _, l := range lefts {
			out = append(out, quantize(int(costs[r*size+l])))
		}
	}
	for _, column := range [][]byte{prefix, suffixLen, suffix, count, pairLow, pairHigh, cost, code, textLen, textLow, textHigh} {
		out = append(out, column...)
	}
	summary := fmt.Sprintf("japanese: %d of %d words kept, %d readings, %d left and %d right classes in %d pairs",
		entries, read, len(keys), len(lefts), len(rights), len(pairs))
	return out, summary, nil
}
