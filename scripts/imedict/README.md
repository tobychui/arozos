# imedict

Compiles the dictionaries of the Zhuyin, the Japanese, the Cangjie / Quick and
the Korean input methods ([`src/web/ZhuyinIME/`](../../src/web/ZhuyinIME/),
[`src/web/JapaneseIME/`](../../src/web/JapaneseIME/),
[`src/web/CangjieIME/`](../../src/web/CangjieIME/),
[`src/web/KoreanIME/`](../../src/web/KoreanIME/)) from open source word lists
and code tables. Standard library only. The compiled files are in git, so this
is only needed to update them.

```
cd scripts/imedict
go run . zhuyin   <McBopomofo>/Source/Data
go run . japanese <mozc>/src/data/dictionary_oss
go run . cangjie  <folder with the three code tables> <McBopomofo>/Source/Data
go run . korean   <libhangul>/data/hanja
go test ./...
node ../../src/web/ZhuyinIME/tests/ime.test.js
node ../../src/web/JapaneseIME/tests/ime.test.js
node ../../src/web/CangjieIME/tests/ime.test.js
node ../../src/web/KoreanIME/tests/ime.test.js
```

The same sources always give the same bytes. The node tests type with the new
files: run them after every update, and look at what
changed before changing a test.

| Dictionary | Source | Commit used | License |
|---|---|---|---|
| `ZhuyinIME/dict/zhuyin.txt.gz` | [McBopomofo](https://github.com/openvanilla/McBopomofo) | `be42b296b2c1b1b88af8d5cc16592ea4b02a35c7` | MIT |
| `JapaneseIME/dict/japanese.bin.gz` | [Mozc](https://github.com/google/mozc) `dictionary_oss` | `3ad5dc3e78f4104d9ce24ab573eb0767ce87052d` | BSD-3-Clause, IPAdic, public domain (Okinawa dictionary) |
| `CangjieIME/dict/cangjie.txt.gz` | [Cangjie3-Plus](https://github.com/Arthurmcarthur/Cangjie3-Plus) (third generation) | `26a3e71f6328ab3aa0505304803bb8d8092ee785` | MIT |
| | [Cangjie5](https://github.com/Jackchows/Cangjie5) (fifth generation) | `c04351d6cedc5b1413549cd1945f93e6dafa1444` | MIT |
| | McBopomofo, how common characters are | as above | MIT |
| `KoreanIME/dict/hanja.txt.gz` | [libhangul](https://github.com/libhangul/libhangul), only its Hanja dictionary | `717409ce61524bb3d8426060a384822f21354c62` | BSD-3-Clause (the library itself is LGPL and not used) |
| `JyutpingIME/dict/*.txt.gz` | [HomePage-v5](https://github.com/yeungalan/HomePage-v5) by Alan Yeung, taken over as they are | see the head of the files | see `JyutpingIME/dict/NOTICE.txt` |

Each `dict/NOTICE.txt` ships with its dictionary and must stay with it. When a
license or a copyright year changes there, run `scripts/licensegen` too.

## Files read

- **McBopomofo:** `BPMFBase.txt`, `BPMFMappings.txt`, `phrase.occ`,
  `exclusion.txt`, `heterophony1.list` to `heterophony3.list` and
  `Postprocess.txt`. Scores are worked out the way its own
  `main_compiler.py` does.
- **Mozc:** `dictionary00.txt` to `dictionary09.txt`, `id.def` and
  `connection_single_column.txt`.
- **Cangjie:** `cj3.txt` of Cangjie3-Plus, `Cangjie5_TC.txt` and
  `Cangjie5_special.txt` of Cangjie5, all in one folder, and `phrase.occ` and
  `BPMFBase.txt` of McBopomofo. `Cangjie5_special.txt` only says which
  characters to keep: those computers have fonts for, about 30000.
- **libhangul:** `hanja.txt`.

Mozc's list holds more than a million words, too many for a browser. The limits
at the top of `japanese.go` (`nameLimit`, `wordLimit`, `compoundLimit`) say how
rare a word may be: raising them makes the file bigger and finds more names.

## zhuyin.txt.gz

Text in UTF-8, gzipped. Lines starting with `#` are comments.

```
=ㄅㄚ ㄅㄚˇ ...                 every syllable, in order
<reading>\t<score><word>\t<score><word>...
```

- A reading has one character per syllable: U+0100 plus its place in the `=`
  line. Lines are sorted by reading, words by score, best first.
- A score is two characters, each a digit of base 90 counted from `!`
  (U+0021), high digit first: -log10 of how often the word is used, in steps
  of 0.002. Smaller is better.

## cangjie.txt.gz

Text in UTF-8, gzipped. Lines starting with `#` are comments.

```
=的是一不有在...                 characters by how common they are, best first
<code>\t<characters>             the same in both generations
<code>\t<third>\t<fifth>         where they differ; either may be empty
```

- The characters of a code are in the order of the source, which knows better
  than a count: 熬 comes before the more common 熱, whose usual code is another
  one. The first line is for Quick, whose lists the browser puts together.
- McBopomofo counted text from Taiwan, so the characters of written Cantonese
  get a count of their own (`cantonese` in `cangjie.go`).
- `windowsCodes` adds the codes of the third generation that Windows has and
  Cangjie3-Plus leaves out on purpose, such as `yhhqm` for 產.

## hanja.txt.gz

Text in UTF-8, gzipped. Lines starting with `#` are comments. Lines are sorted
by reading, so the browser searches the text as it is.

```
한국\t韓國\t寒國
한\t韓나라 이름 한, 한나라 한\t漢한수 한 ...      a single character has its meanings
```

- The order of the source is kept: it has the usual word first for about nine
  in ten everyday words, better than sorting by how often Chinese text uses
  them. `commonWords` in `korean.go` corrects those found wrong; add to it
  when a user reports another.
- Left out: words that are Hanja only in part, and rare characters most fonts
  do not have.

## japanese.bin.gz ("AJD2")

Binary, little endian, gzipped. Costs are Mozc's divided by 64, one byte each.

| Part | Size |
|---|---|
| `AJD2` | 4 |
| readings, words, pairs, left ids, right ids, bytes of suffixes, units of text, cost step, special words | 9 x u32 |
| left and right id of every special word (`specialWords`) | 2 x u16 each |
| left id of every pair, then right id of every pair | u16 each |
| class of every left id, then of every right id (`classContent` ...) | u8 each |
| connection costs, one row of all left ids per right id | u8 each |
| per reading: kana shared with the reading before, kana of its own | u8 column each |
| the own kana of all readings | suffix bytes |
| per reading: number of words | u8 |
| per word: pair (low column, high column), cost, how it is written, units of text | u8 column each |
| all text in UTF-16 (low column, high column) | 2 x units |

- Columns instead of records, because they compress much better.
- A kana is one byte: U+3041 to U+3096 minus U+3040, and 0x60 for `ー`.
- How a word is written: 0 as its reading, 1 as its reading in katakana, 2 + n
  as its text followed by the last n kana of the reading (食べる is 食 and 4).
- Only word class ids in use are kept, numbered anew; id 0 is the start and
  the end of a sentence.

A change of the layout needs a new magic, here and in
`JapaneseIME/js/engine.js`.
