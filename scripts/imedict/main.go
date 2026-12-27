// Command imedict compiles the dictionaries of the input methods in
// src/web/*IME/dict from open source word lists.
//
//	go run . zhuyin   <McBopomofo Source/Data folder>
//	go run . japanese <Mozc src/data/dictionary_oss folder>
//	go run . cangjie  <folder with the code tables> <McBopomofo Source/Data folder>
//	go run . korean   <libhangul data/hanja folder>
//
// The Jyutping dictionary is taken over as it is, see README.md. Where to get
// the sources, their licenses and the file formats are described there too.
package main

import (
	"bytes"
	"compress/gzip"
	"flag"
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	web := flag.String("web", filepath.Join("..", "..", "src", "web"), "ArozOS web root to write into")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "usage: imedict [-web ../../src/web] zhuyin|japanese|cangjie|korean <source folder> ...")
	}
	flag.Parse()
	oneFolder := func(run func(folder string) ([]byte, string, error)) func(folders []string) ([]byte, string, error) {
		return func(folders []string) ([]byte, string, error) { return run(folders[0]) }
	}
	compile := map[string]struct {
		target  string
		folders int
		run     func(folders []string) ([]byte, string, error)
	}{
		"zhuyin":   {filepath.Join("ZhuyinIME", "dict", "zhuyin.txt.gz"), 1, oneFolder(compileZhuyin)},
		"japanese": {filepath.Join("JapaneseIME", "dict", "japanese.bin.gz"), 1, oneFolder(compileJapanese)},
		"cangjie":  {filepath.Join("CangjieIME", "dict", "cangjie.txt.gz"), 2, compileCangjie},
		"korean":   {filepath.Join("KoreanIME", "dict", "hanja.txt.gz"), 1, oneFolder(compileKorean)},
	}
	job, ok := compile[flag.Arg(0)]
	if !ok || flag.NArg() != 1+job.folders {
		flag.Usage()
		os.Exit(2)
	}
	data, summary, err := job.run(flag.Args()[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "imedict:", err)
		os.Exit(1)
	}
	packed, err := pack(data)
	if err != nil {
		fmt.Fprintln(os.Stderr, "imedict:", err)
		os.Exit(1)
	}
	target := filepath.Join(*web, job.target)
	if err := writeAtomically(target, packed); err != nil {
		fmt.Fprintln(os.Stderr, "imedict:", err)
		os.Exit(1)
	}
	fmt.Println(summary)
	fmt.Printf("%s: %d bytes, %d unpacked\n", target, len(packed), len(data))
}

// pack gzips data. The header carries no name or time, so the same sources
// always give the same file.
func pack(data []byte) ([]byte, error) {
	var out bytes.Buffer
	z, err := gzip.NewWriterLevel(&out, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	if _, err := z.Write(data); err != nil {
		return nil, err
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// writeAtomically writes a file next to its target and renames it, so an
// interrupted run never leaves half a dictionary.
func writeAtomically(target string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}
