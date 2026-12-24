package main

import (
	"fmt"
	"math"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The Zhuyin dictionary: the words, readings and usage counts of the
// McBopomofo project, scored the way its own compiler does (a unigram model:
// the base 10 logarithm of how often a word is used). See README.md for the
// file format.

const (
	unknownScore    = -99.0 // a character of the base table without a count
	secondReading   = -6.8  // a reading that is not the usual one of a character
	lengthScale     = 2.7   // longer words are preferred by this much a character
	firstSyllable   = 0x100 // the character standing for syllable 0 in a reading
	scoreDigits     = 90    // digits of a score, from firstScoreDigit on
	firstScoreDigit = 0x21
	scoreStep       = 0.002
)

type zhWord struct {
	word  string
	score float64
}

type zhModel map[string][]zhWord // reading ("ㄋㄧˇ-ㄏㄠˇ") -> words, best first

// dataLines calls each for the fields of every line that is not a comment.
func dataLines(path string, fields int, each func(f []string) error) error {
	return readLines(path, func(line string) error {
		if strings.HasPrefix(line, "#") || strings.TrimSpace(line) == "" {
			return nil
		}
		f := strings.Fields(line)
		if len(f) < fields {
			return fmt.Errorf("unexpected line %q", line)
		}
		return each(f)
	})
}

// phraseScores reads phrase.occ and exclusion.txt: the counts, less those of
// longer words the shorter one was only a part of, as logarithms.
func phraseScores(folder string) (order []string, scores map[string]float64, err error) {
	counts := map[string]float64{}
	if err = dataLines(filepath.Join(folder, "phrase.occ"), 2, func(f []string) error {
		n, err := strconv.Atoi(f[1])
		if err != nil {
			return err
		}
		if _, seen := counts[f[0]]; !seen {
			order = append(order, f[0])
		}
		counts[f[0]] = float64(n)
		return nil
	}); err != nil {
		return nil, nil, err
	}
	if err = dataLines(filepath.Join(folder, "exclusion.txt"), 2, func(f []string) error {
		part, whole := f[0], f[1]
		if !strings.Contains(whole, part) {
			return nil
		}
		_, a := counts[part]
		b, ok := counts[whole]
		if a && ok {
			counts[part] -= b
		}
		return nil
	}); err != nil {
		return nil, nil, err
	}
	scale := func(word string) float64 {
		return math.Pow(lengthScale, float64(utf8.RuneCountInString(word)-1))
	}
	total := 0.0
	for _, word := range order {
		total += scale(word) * counts[word]
	}
	scores = make(map[string]float64, len(counts))
	for _, word := range order {
		scores[word] = math.Log10(scale(word) * math.Max(counts[word], 0.5) / total)
	}
	return order, scores, nil
}

// readZhuyin builds the model the way McBopomofo's main_compiler.py does.
func readZhuyin(folder string) (zhModel, error) {
	// The usual, second and third reading of characters with several.
	var usual [3]map[string]string
	for i := range usual {
		usual[i] = map[string]string{}
		name := fmt.Sprintf("heterophony%d.list", i+1)
		if err := dataLines(filepath.Join(folder, name), 2, func(f []string) error {
			usual[i][f[0]] = f[1]
			return nil
		}); err != nil {
			return nil, err
		}
	}
	readings := map[string][]string{}
	var characters []string
	if err := dataLines(filepath.Join(folder, "BPMFBase.txt"), 5, func(f []string) error {
		if _, seen := readings[f[0]]; !seen {
			characters = append(characters, f[0])
		}
		readings[f[0]] = append(readings[f[0]], f[1])
		return nil
	}); err != nil {
		return nil, err
	}
	if err := dataLines(filepath.Join(folder, "BPMFMappings.txt"), 2, func(f []string) error {
		readings[f[0]] = append(readings[f[0]], strings.Join(f[1:], "-"))
		return nil
	}); err != nil {
		return nil, err
	}
	phrases, scores, err := phraseScores(folder)
	if err != nil {
		return nil, err
	}

	model := zhModel{}
	add := func(word string, score float64) {
		for _, reading := range readings[word] {
			s := score
			if utf8.RuneCountInString(word) == 1 {
				s = readingScore(word, reading, score, usual)
			}
			model[reading] = append(model[reading], zhWord{word, s})
		}
	}
	// Characters in the order of the base table: it decides between rare ones.
	isCharacter := map[string]bool{}
	for _, c := range characters {
		isCharacter[c] = true
		if score, ok := scores[c]; ok {
			add(c, score)
		} else {
			add(c, unknownScore)
		}
	}
	for _, word := range phrases {
		if !isCharacter[word] {
			add(word, scores[word])
		}
	}
	for reading := range model {
		model.sort(reading)
	}
	return model, nil
}

// readingScore is the score of a character with one of its readings: less for
// its second and third usual reading, and a fixed low one for the rest.
func readingScore(word, reading string, score float64, usual [3]map[string]string) float64 {
	first, several := usual[0][word]
	if !several || first == reading {
		return score
	}
	for i := 1; i < 3; i++ {
		if usual[i][word] == reading {
			return math.Max(score-math.Ln2*float64(i), secondReading)
		}
	}
	return secondReading
}

func (m zhModel) sort(reading string) {
	list := m[reading]
	sort.SliceStable(list, func(a, b int) bool { return list[a].score > list[b].score })
}

func (m zhModel) find(reading, word string) int {
	for i, w := range m[reading] {
		if w.word == word {
			return i
		}
	}
	return -1
}

// postprocess applies the corrections of Postprocess.txt. Its assertions are
// checked by the tests of the input method, which run the real converter.
func (m zhModel) postprocess(path string) error {
	epsilon := scoreStep
	return dataLines(path, 1, func(f []string) error {
		if !strings.HasPrefix(f[0], "promote-over-") {
			return nil
		}
		if len(f) < 3 {
			return fmt.Errorf("incomplete directive %q", strings.Join(f, " "))
		}
		word, reading := f[1], f[2]
		at := m.find(reading, word)
		if at < 0 {
			return fmt.Errorf("%s (%s) is not in the dictionary", word, reading)
		}
		target := 0.0
		if f[0] == "promote-over-peers" {
			target = m[reading][0].score
		} else {
			for _, syllable := range strings.Split(reading, "-") {
				if len(m[syllable]) == 0 {
					return fmt.Errorf("no character is read %s", syllable)
				}
				target += m[syllable][0].score
			}
		}
		m[reading][at].score = math.Max(m[reading][at].score, target+epsilon)
		m.sort(reading)
		return nil
	})
}

// encodeScore writes a score as two characters, the better the smaller.
func encodeScore(score float64) string {
	v := int(math.Round(-score / scoreStep))
	v = max(0, min(scoreDigits*scoreDigits-1, v))
	return string([]byte{byte(firstScoreDigit + v/scoreDigits), byte(firstScoreDigit + v%scoreDigits)})
}

func (m zhModel) encode() ([]byte, int, int, error) {
	seen := map[string]bool{}
	var syllables, readings []string
	for reading := range m {
		readings = append(readings, reading)
		for _, s := range strings.Split(reading, "-") {
			if !seen[s] {
				seen[s] = true
				syllables = append(syllables, s)
			}
		}
	}
	sort.Strings(syllables)
	sort.Strings(readings)
	if firstSyllable+len(syllables) > 0x800 {
		return nil, 0, 0, fmt.Errorf("%d syllables do not fit two byte characters", len(syllables))
	}
	code := map[string]string{}
	for i, s := range syllables {
		code[s] = string(rune(firstSyllable + i))
	}
	var out strings.Builder
	out.WriteString("# Zhuyin dictionary compiled by scripts/imedict from the data of McBopomofo\n")
	out.WriteString("# (https://github.com/openvanilla/McBopomofo), Copyright (c) 2011-2026 Mengjuei Hsieh et al., MIT License.\n")
	out.WriteString("=" + strings.Join(syllables, " ") + "\n")
	words := 0
	for _, reading := range readings {
		for _, s := range strings.Split(reading, "-") {
			out.WriteString(code[s])
		}
		for _, w := range m[reading] {
			out.WriteString("\t" + encodeScore(w.score) + w.word)
			words++
		}
		out.WriteByte('\n')
	}
	return []byte(out.String()), len(syllables), words, nil
}

func compileZhuyin(folder string) ([]byte, string, error) {
	model, err := readZhuyin(folder)
	if err != nil {
		return nil, "", err
	}
	if err := model.postprocess(filepath.Join(folder, "Postprocess.txt")); err != nil {
		return nil, "", err
	}
	data, syllables, words, err := model.encode()
	return data, fmt.Sprintf("zhuyin: %d words, %d readings, %d syllables", words, len(model), syllables), err
}
