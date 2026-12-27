package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// commonWords are words whose usual Hanja the source lists after a rarer one,
// found by looking up two hundred everyday words. Sorting by how often Chinese
// text uses a word was tried and is no better than the order of the source.
var commonWords = map[string]string{
	"감사": "感謝", "계획": "計劃", "고려": "高麗", "대구": "大邱", "미국": "美國", "백제": "百濟",
	"역사": "歷史", "연락": "連絡", "유아": "幼兒", "이유": "理由", "조선": "朝鮮", "주의": "注意",
	"한국": "韓國",
}

// koWord is a way to write a reading in Hanja; single characters have a note
// with their meanings.
type koWord struct {
	text, note string
}

func isSyllable(r rune) bool {
	return r >= 0xac00 && r <= 0xd7a3
}

// isHanja tells the characters fonts have. The compatibility ideographs are
// second copies of others, and are left out.
func isHanja(r rune) bool {
	return r >= 0x3400 && r <= 0x4dbf || r >= 0x4e00 && r <= 0x9fff
}

func all(text string, test func(rune) bool) bool {
	for _, r := range text {
		if !test(r) {
			return false
		}
	}
	return text != ""
}

// readHanja reads hanja.txt of libhangul: "reading:hanja:meanings" a line.
// Words that are Hanja only in part (강한자리) are of no use for conversion.
func readHanja(path string) (map[string][]koWord, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	words, seen := map[string][]koWord{}, map[string]bool{}
	scanner := bufio.NewScanner(f)
	for n := 1; scanner.Scan(); n++ {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) != 3 || fields[0] == "" || fields[1] == "" || strings.ContainsAny(line, "\t") {
			return nil, fmt.Errorf("%s:%d: cannot read %q", filepath.Base(path), n, line)
		}
		reading, text := fields[0], fields[1]
		if !all(reading, isSyllable) || !all(text, isHanja) || len([]rune(reading)) != len([]rune(text)) || seen[reading+text] {
			continue
		}
		seen[reading+text] = true
		word := koWord{text: text}
		if len([]rune(reading)) == 1 {
			word.note = strings.TrimSpace(fields[2])
		}
		words[reading] = append(words[reading], word)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if len(words) == 0 {
		return nil, errors.New(filepath.Base(path) + " has no words")
	}
	return words, nil
}

// compileKorean makes the Hanja dictionary: a line for each reading, sorted,
// so the browser can search the text as it is.
func compileKorean(folder string) ([]byte, string, error) {
	words, err := readHanja(filepath.Join(folder, "hanja.txt"))
	if err != nil {
		return nil, "", err
	}
	for reading, text := range commonWords {
		list := words[reading]
		sort.SliceStable(list, func(a, b int) bool { return list[a].text == text && list[b].text != text })
	}
	readings, count := make([]string, 0, len(words)), 0
	for reading, list := range words {
		readings = append(readings, reading)
		count += len(list)
	}
	sort.Strings(readings)

	var out bytes.Buffer
	out.WriteString("# Hanja by their Korean reading, compiled by scripts/imedict, see NOTICE.txt\n")
	for _, reading := range readings {
		out.WriteString(reading)
		for _, word := range words[reading] {
			out.WriteString("\t" + word.text + word.note)
		}
		out.WriteString("\n")
	}
	return out.Bytes(), fmt.Sprintf("korean: %d readings, %d ways to write them", len(readings), count), nil
}
