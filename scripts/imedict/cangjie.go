package main

import (
	"fmt"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The Cangjie dictionary, which Quick (its first and last letter) is worked
// out from in the browser: the code tables of the third and the fifth
// generation by the Cangjie3-Plus and Cangjie5 projects, cut down to the
// characters computers have fonts for. See README.md for the file format.

const maxCangjieCode = 5 // letters of a code

// windowsCodes are codes of the third generation that Windows and other
// systems built on Big5 have and Cangjie3-Plus leaves out on purpose: the
// official table gave these characters the code of another way of writing them
// (its change_summary.md, section 2).
var windowsCodes = []cjEntry{
	{"qhxm", "捏"}, {"qfbq", "撐"}, {"hgi", "丟"}, {"hkr", "吞"},
	{"yhhhh", "彥"}, {"yhhqm", "產"}, {"lmyq", "羋"}, {"yihxo", "螤"},
}

// Characters of written Cantonese. The word counts come from Taiwan, where
// nobody writes them, so they get the count of a character about as common:
// Quick has long lists, and in Hong Kong these are typed all the time.
var cantonese = []struct {
	characters string
	count      int
}{
	{"嘅係唔咗佢哋喺嗰啲冇嘢咩嚟噉咁啱乜睇", 7000},
	{"嘞喇囉咋吖呀啦喎噃啩㗎嘥攞諗揾搵俾畀嗌攰咪啫吓嗱嘩噏曱甴餸瞓氹冚奀孭掟揼摷撳攪攬枱櫈瀡煲燶癲篤罅脷薯衫褸踎蹺軚閂靚靓鬧𠝹𡁻𨋢𠮶𡃁𢱕𥄫𨅝", 900},
}

type cjEntry struct {
	code, character string
}

type cjTable struct {
	codes      []string            // in the order of the source
	characters map[string][]string // code -> characters, the usual one first
}

func (t *cjTable) add(e cjEntry) {
	list, seen := t.characters[e.code]
	if !seen {
		t.codes = append(t.codes, e.code)
	}
	for _, c := range list {
		if c == e.character {
			return
		}
	}
	t.characters[e.code] = append(list, e.character)
}

// addBefore puts a character in front of the less common ones of its code.
func (t *cjTable) addBefore(e cjEntry, counts map[string]int) {
	t.add(e)
	list := t.characters[e.code]
	for i := len(list) - 1; i > 0 && list[i] == e.character && counts[e.character] > counts[list[i-1]]; i-- {
		list[i], list[i-1] = list[i-1], list[i]
	}
}

func validCode(code string) bool {
	if code == "" || len(code) > maxCangjieCode {
		return false
	}
	return strings.Trim(code, "abcdefghijklmnopqrstuvwxyz") == ""
}

func isIdeograph(c string) bool {
	r, _ := utf8.DecodeRuneInString(c)
	return unicode.In(r, unicode.Unified_Ideograph, unicode.Radical) || r >= 0xf900 && r <= 0xfaff || r >= 0x20000
}

// readCangjie5 calls each for the lines of a table of Cangjie5: character, tab,
// code. The lines before the table explain its notes.
func readCangjie5(path string, each func(e cjEntry)) error {
	found := 0
	err := readLines(path, func(line string) error {
		f := strings.Split(line, "\t")
		if len(f) < 2 || utf8.RuneCountInString(f[0]) != 1 {
			return nil
		}
		if !validCode(f[1]) {
			return fmt.Errorf("unexpected code in %q", line)
		}
		found++
		each(cjEntry{f[1], f[0]})
		return nil
	})
	if err == nil && found == 0 {
		err = fmt.Errorf("%s: no codes found", filepath.Base(path))
	}
	return err
}

// readCangjie3 does the same for Cangjie3-Plus: after [DATA] a code, spaces
// and a character, which is a (wide) space itself once.
func readCangjie3(path string, each func(e cjEntry)) error {
	data, found := false, 0
	err := readLines(path, func(line string) error {
		if !data || line == "" {
			data = data || line == "[DATA]"
			return nil
		}
		code, character, _ := strings.Cut(line, " ")
		character = strings.TrimLeft(character, " ")
		if !validCode(code) || utf8.RuneCountInString(character) != 1 {
			return fmt.Errorf("unexpected line %q", line)
		}
		found++
		each(cjEntry{code, character})
		return nil
	})
	if err == nil && found == 0 {
		err = fmt.Errorf("%s: no codes found", filepath.Base(path))
	}
	return err
}

// characterRanks gives the characters by how common they are, from the counts
// of McBopomofo. Those of Big5 nobody counted come last, in its own order.
func characterRanks(folder string) (order []string, counts map[string]int, err error) {
	counts = map[string]int{}
	seen := map[string]bool{}
	add := func(c string) {
		if !seen[c] {
			seen[c] = true
			order = append(order, c)
		}
	}
	if err = dataLines(filepath.Join(folder, "phrase.occ"), 2, func(f []string) error {
		if utf8.RuneCountInString(f[0]) != 1 {
			return nil
		}
		n, err := strconv.Atoi(f[1])
		if err != nil {
			return err
		}
		counts[f[0]] = n
		if n > 0 {
			add(f[0])
		}
		return nil
	}); err != nil {
		return nil, nil, err
	}
	for _, group := range cantonese {
		for _, r := range group.characters {
			counts[string(r)] = max(counts[string(r)], group.count)
			add(string(r))
		}
	}
	if err = dataLines(filepath.Join(folder, "BPMFBase.txt"), 5, func(f []string) error {
		if f[4] == "big5" && utf8.RuneCountInString(f[0]) == 1 {
			add(f[0])
		}
		return nil
	}); err != nil {
		return nil, nil, err
	}
	sort.SliceStable(order, func(a, b int) bool { return counts[order[a]] > counts[order[b]] })
	return order, counts, nil
}

// compileCangjie takes the folder with the code tables and the one with the
// data of McBopomofo.
func compileCangjie(folders []string) ([]byte, string, error) {
	order, counts, err := characterRanks(folders[1])
	if err != nil {
		return nil, "", err
	}
	// Characters computers can usually show, by the Cangjie5 project
	shown := map[string]bool{}
	if err := readCangjie5(filepath.Join(folders[0], "Cangjie5_special.txt"), func(e cjEntry) { shown[e.character] = true }); err != nil {
		return nil, "", err
	}
	third := &cjTable{characters: map[string][]string{}}
	if err := readCangjie3(filepath.Join(folders[0], "cj3.txt"), func(e cjEntry) {
		// It has symbols, kana and more besides, all under z
		if shown[e.character] || !isIdeograph(e.character) {
			third.add(e)
		}
	}); err != nil {
		return nil, "", err
	}
	for _, e := range windowsCodes {
		third.addBefore(e, counts)
	}
	fifth := &cjTable{characters: map[string][]string{}}
	if err := readCangjie5(filepath.Join(folders[0], "Cangjie5_TC.txt"), func(e cjEntry) {
		if shown[e.character] {
			fifth.add(e)
		}
	}); err != nil {
		return nil, "", err
	}
	data, characters := encodeCangjie(third, fifth, order)
	return data, fmt.Sprintf("cangjie: %d characters, %d codes of the third and %d of the fifth generation",
		characters, len(third.codes), len(fifth.codes)), nil
}

func encodeCangjie(third, fifth *cjTable, order []string) ([]byte, int) {
	known := map[string]bool{}
	codes := map[string]bool{}
	for _, table := range []*cjTable{third, fifth} {
		for code, characters := range table.characters {
			codes[code] = true
			for _, c := range characters {
				known[c] = true
			}
		}
	}
	sorted := make([]string, 0, len(codes))
	for code := range codes {
		sorted = append(sorted, code)
	}
	sort.Strings(sorted)

	var out strings.Builder
	out.WriteString("# Cangjie codes compiled by scripts/imedict from Cangjie3-Plus and Cangjie5\n")
	out.WriteString("# (https://github.com/Arthurmcarthur/Cangjie3-Plus, https://github.com/Jackchows/Cangjie5) and the character\n")
	out.WriteString("# counts of McBopomofo (https://github.com/openvanilla/McBopomofo). All MIT License, see NOTICE.txt.\n")
	out.WriteString("=")
	for _, c := range order {
		if known[c] {
			out.WriteString(c)
		}
	}
	out.WriteString("\n")
	for _, code := range sorted {
		a, b := strings.Join(third.characters[code], ""), strings.Join(fifth.characters[code], "")
		out.WriteString(code + "\t" + a)
		if a != b {
			out.WriteString("\t" + b)
		}
		out.WriteString("\n")
	}
	return []byte(out.String()), len(known)
}
