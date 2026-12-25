/*
    Jyutping IME - conversion engine

    Turns romanized Cantonese into Chinese characters.

    From engine.ts of the Cantonese input tool by Alan Yeung
    (alanyeung.co/projects/tools/cantonese-input, github.com/yeungalan/HomePage-v5),
    by way of its Go port in Yueping IME. tests/ime.test.js checks it
    against results of that port, so keep the order of every loop: it decides
    between candidates of equal cost.

    What was typed is read as a lattice of possible syllables (letters can
    often be split more than one way, and a fuzzy spelling can stand for
    several syllables), then the dictionary is walked along it as a trie keyed
    by toneless Jyutping. That gives the candidates for the start of the input
    and the most likely reading of all of it as a sentence: words chained by how
    common each is and how likely it is after the word before it.
*/

(function (global) {
    "use strict";

    var Romanization = global.JyutpingRomanization ||
        (typeof require !== "undefined" ? require("./romanization.js") : null);

    /* ---------------------------------------------------------- Dictionary */

    var SCORE_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    var SCORE = new Int8Array(128).fill(-1);
    for (var s = 0; s < SCORE_DIGITS.length; s++) {
        SCORE[SCORE_DIGITS.charCodeAt(s)] = s;
    }

    /*
        Words of a line, each followed by one digit (its score). Words are
        Chinese characters, so the ASCII digit marks where the next one starts.
    */
    function scoredWords(text, start, end, fn) {
        var from = start;
        for (var i = start; i < end; i++) {
            var c = text.charCodeAt(i);
            if (c < 128 && SCORE[c] >= 0) {
                fn(text.slice(from, i), SCORE[c]);
                from = i + 1;
            }
        }
    }

    function Dictionary() {
        this.texts = [];
        //toneless Jyutping ("nei hou") -> {more, lines, entries}
        this.nodes = new Map();
        //every toneless syllable, in the order first seen
        this.syllables = [];
        this.syllableSet = new Set();
        //a name in letters ("mongkok") -> the words it stands for
        this.names = new Map();
        //word -> the line of the words likely to follow it
        this.followerLines = new Map();
        this.followerCache = new Map();
        this.nameReadings = null;
    }

    Dictionary.prototype.node = function (key) {
        var node = this.nodes.get(key);
        if (!node) {
            node = { more: false, lines: null, entries: null };
            this.nodes.set(key, node);
        }
        return node;
    };

    /*
        Reads a dictionary file:
            reading line  Jyutping with tones, a tab, the words read that way,
                          each followed by its score
            @ line        @name<tab>word word...: a name typed in letters
            > line        >word<tab> then the words likely to follow it, each
                          with a digit for its bonus (quarter units of ln)
        Only the keys are read here; the words of a key when it is first used.
        A generator, so the caller can spread the work: it yields now and then.
    */
    Dictionary.prototype.parse = function* (text) {
        var source = this.texts.length;
        this.texts.push(text);
        var at = 0, lines = 0;
        while (at < text.length) {
            if ((++lines & 2047) === 0) {
                yield at / text.length;
            }
            var end = text.indexOf("\n", at);
            if (end < 0) {
                end = text.length;
            }
            var lineStart = at;
            at = end + 1;
            if (end > lineStart && text.charCodeAt(end - 1) === 13) {
                end--;
            }
            var first = text[lineStart];
            if (end === lineStart || first === "#") {
                continue;
            }
            var tab = text.indexOf("\t", lineStart);
            if (tab < 0 || tab > end) {
                continue;
            }
            if (first === "@") {
                this.names.set(text.slice(lineStart + 1, tab), text.slice(tab + 1, end).split(" "));
                continue;
            }
            if (first === ">") {
                this.followerLines.set(text.slice(lineStart + 1, tab), [source, tab + 1, end]);
                continue;
            }
            var reading = text.slice(lineStart, tab);
            var key = "", from = 0;
            while (from < reading.length) {
                var space = reading.indexOf(" ", from);
                if (space < 0) {
                    space = reading.length;
                }
                var bare = reading.slice(from, space - 1);
                if (!this.syllableSet.has(bare)) {
                    this.syllableSet.add(bare);
                    this.syllables.push(bare);
                }
                if (key !== "") {
                    this.node(key).more = true;
                    key += " " + bare;
                } else {
                    key = bare;
                }
                from = space + 1;
            }
            var target = this.node(key);
            (target.lines = target.lines || []).push(source, lineStart, tab, end);
            target.entries = null;
        }
    };

    //The words of a node, most common first
    Dictionary.prototype.entries = function (node) {
        if (node.entries) {
            return node.entries;
        }
        var entries = [];
        var lines = node.lines || [];
        for (var i = 0; i < lines.length; i += 4) {
            var text = this.texts[lines[i]];
            var reading = text.slice(lines[i + 1], lines[i + 2]);
            var tones = reading.replace(/[^0-9]/g, "");
            scoredWords(text, lines[i + 2] + 1, lines[i + 3], function (word, score) {
                entries.push({ word: word, reading: reading, tones: tones, score: score });
            });
        }
        entries.sort(function (a, b) { return b.score - a.score; });
        node.entries = entries;
        return entries;
    };

    Dictionary.prototype.hasFollowers = function (word) {
        return this.followerLines.has(word);
    };

    //How much likelier word is after before (ln), 0 if no likelier
    Dictionary.prototype.follower = function (before, word) {
        var next = this.followerCache.get(before);
        if (!next) {
            var line = this.followerLines.get(before);
            next = new Map();
            if (line) {
                scoredWords(this.texts[line[0]], line[1], line[2], function (w, bonus) {
                    next.set(w, bonus / 4);
                });
            }
            if (this.followerCache.size > 2000) {
                this.followerCache.clear();
            }
            this.followerCache.set(before, next);
        }
        return next.get(word) || 0;
    };

    //The usual reading of a place typed by its name in letters, or ""
    Dictionary.prototype.readingOf = function (word) {
        if (!this.nameReadings) {
            var wanted = new Set(), best = new Map(), self = this;
            this.names.forEach(function (words) {
                words.forEach(function (w) { wanted.add(w); });
            });
            this.nameReadings = new Map();
            this.nodes.forEach(function (node) {
                var lines = node.lines || [];
                for (var i = 0; i < lines.length; i += 4) {
                    var text = self.texts[lines[i]];
                    scoredWords(text, lines[i + 2] + 1, lines[i + 3], function (w, score) {
                        if (!wanted.has(w)) {
                            return;
                        }
                        var reading = text.slice(lines[i + 1], lines[i + 2]);
                        var known = best.get(w);
                        if (known === undefined || score > known || (score === known && reading < self.nameReadings.get(w))) {
                            best.set(w, score);
                            self.nameReadings.set(w, reading);
                        }
                    });
                }
            });
        }
        return this.nameReadings.get(word) || "";
    };

    /* --------------------------------------------------- Reading the input */

    var MACRON = 1, ACUTE = 2, GRAVE = 3;
    var TONE_MARKS = { "\u0304": MACRON, "\u0301": ACUTE, "\u0300": GRAVE };
    var TONE_DIGITS = { "1": 1, "7": 1, "2": 2, "3": 3, "8": 3, "4": 4, "5": 5, "6": 6, "9": 6 };
    var SEPARATOR = /['\u2019`\-_\s]/;
    var MARK = /\p{M}/u;

    /*
        The input as letters, with tones, tone marks and separators on them:
        {char (a-z or ""), start, end, mark, tone, boundary}
    */
    function readLetters(input) {
        var letters = [];
        input.forEach(function (char, index) {
            var last = letters.length > 0 ? letters[letters.length - 1] : null;
            var decomposed = Array.from(char.normalize("NFD"));
            var base = decomposed[0].toLowerCase();
            if (base >= "a" && base <= "z" && base.length === 1) {
                var mark = 0;
                for (var i = 1; i < decomposed.length && !mark; i++) {
                    mark = TONE_MARKS[decomposed[i]] || 0;
                }
                letters.push({ char: base, start: index, end: index + 1, mark: mark, tone: 0, boundary: false });
            } else if (MARK.test(char)) {
                //A combining mark typed separately belongs to the letter before it
                if (last) {
                    last.mark = last.mark || TONE_MARKS[char] || 0;
                    last.end = index + 1;
                }
            } else if (TONE_DIGITS[char] && last && last.char && !last.tone && !last.boundary && last.end === index) {
                last.tone = TONE_DIGITS[char];
                last.end = index + 1;
            } else if (SEPARATOR.test(char)) {
                if (last) {
                    last.boundary = true;
                }
            } else {
                if (last) {
                    last.boundary = true;
                }
                letters.push({ char: "", start: index, end: index + 1, mark: 0, tone: 0, boundary: true });
            }
        });
        return letters;
    }

    //Longest spelling of one syllable (Sidney Lau cheung, Yale yeuhng)
    var MAX_SPELLING = 7;
    //Finishing a syllable that is still being typed, by how many letters it has
    var COMPLETION_COST = [0, 0.8, 0.5, 0.3];
    var ALPHABET = "abcdefghijklmnopqrstuvwxyz";

    function isVowel(c) {
        return "aeiouy".indexOf(c) >= 0;
    }

    /*
        The spellings one slip away (a letter left out, typed twice, swapped or
        wrong) with costs. A slip costs more than a common word's edge over a
        rarer one, so splitting oddly to reach common words does not beat
        reading it as typed.
    */
    function typoNeighbours(text) {
        var out = new Map(), n = text.length, i, c;
        function add(candidate, cost) {
            if (candidate === text) {
                return;
            }
            var current = out.get(candidate);
            if (current !== undefined && current <= cost) {
                return;
            }
            out.set(candidate, cost);
        }
        if (n < 2) {
            return out;
        }
        for (i = 0; i <= n; i++) {
            for (c = 0; c < 26; c++) {
                add(text.slice(0, i) + ALPHABET[c] + text.slice(i), 1.5);
            }
        }
        if (n < 3) {
            return out;
        }
        for (i = 0; i < n; i++) {
            var doubled = (i > 0 && text[i] === text[i - 1]) || (i + 1 < n && text[i] === text[i + 1]);
            add(text.slice(0, i) + text.slice(i + 1), doubled ? 0.8 : 1.6);
            for (c = 0; c < 26; c++) {
                if (ALPHABET[c] !== text[i]) {
                    add(text.slice(0, i) + ALPHABET[c] + text.slice(i + 1),
                        isVowel(ALPHABET[c]) && isVowel(text[i]) ? 1.3 : 1.6);
                }
            }
            if (i < n - 1 && text[i] !== text[i + 1]) {
                add(text.slice(0, i) + text[i + 1] + text[i] + text.slice(i + 2), 1.2);
            }
        }
        return out;
    }

    /* ---------------------------------------------------------- Conversion */

    var MAX_WORD_SYLLABLES = 8;
    //Most fuzziness one word may have (costs add up over its syllables)
    var MAX_COST = 3;
    //ln of the dictionary's total uses: a word's probability is uses / total
    var LN_TOTAL = 19.8;
    //A word beats its characters one by one
    var WORD_BONUS = 3;
    //Each unit of fuzziness costs this much log probability in a sentence
    var FUZZY_WEIGHT = 3;
    //Passing a letter through as it is, when no reading covers it
    var LITERAL_COST = 30;
    //Letters read at once
    var MAX_LETTERS = 72;
    //Sentences kept at each point of the input (beam search)
    var BEAM_WIDTH = 8;
    //Words tried at each point of a sentence, per place they end
    var WORDS_PER_STEP = 24;
    //How far a word picked before moves up (ln), at most
    var MAX_LEARNED = 4;
    //Shortest typed name that brings up the places it begins (sing, Singapore)
    var MIN_NAME_PREFIX = 4;
    var MAX_TYPO_CACHE = 4096;

    var NEAR_TONES = { "25": true, "52": true, "36": true, "63": true, "46": true, "64": true };
    var ALL_FUZZY = { nl: true, ng: true, gw: true, coda: true, vowels: true, tones: true, typos: true };

    function Engine(dictionary) {
        this.dict = dictionary;
        this.typos = new Map();
        this.configured = "";
    }

    //Build the spelling map for these settings, unless it already is
    Engine.prototype.configure = function (choice, fuzzy) {
        var key = choice + JSON.stringify(fuzzy);
        if (this.configured === key) {
            return;
        }
        this.configured = key;
        this.fuzzy = fuzzy;
        this.spellings = Romanization.buildSpellingMap(this.dict.syllables, choice, fuzzy);
        this.sortedSpellings = Array.from(this.spellings.keys()).sort();
        this.completions = new Map();
    };

    Engine.prototype.typoNeighbours = function (text) {
        var found = this.typos.get(text);
        if (!found) {
            if (this.typos.size >= MAX_TYPO_CACHE) {
                this.typos.clear();
            }
            found = typoNeighbours(text);
            this.typos.set(text, found);
        }
        return found;
    };

    //The readings of the spellings that start with prefix (still being typed)
    Engine.prototype.complete = function (prefix) {
        var cached = this.completions.get(prefix);
        if (cached) {
            return cached;
        }
        var best = new Map(), list = this.sortedSpellings;
        var low = 0, high = list.length;
        while (low < high) {
            var middle = (low + high) >> 1;
            if (list[middle] < prefix) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        var extra = COMPLETION_COST[Math.min(prefix.length, COMPLETION_COST.length - 1)];
        for (var i = low; i < list.length && list[i].startsWith(prefix); i++) {
            if (list[i] === prefix) {
                continue;
            }
            this.spellings.get(list[i]).forEach(function (r) {
                if (r.cost > 0.5) {
                    return;
                }
                var key = r.low ? r.syllable + "h" : r.syllable;
                var cost = r.cost + extra;
                var current = best.get(key);
                if (!current || current.cost > cost) {
                    best.set(key, { syllable: r.syllable, cost: cost, low: r.low });
                }
            });
        }
        var out = Array.from(best.values());
        this.completions.set(prefix, out);
        return out;
    };

    /*
        For each letter, the syllables that can start there and where they end.
        open: the letters run to the end of the input, so the last ones may be
        a syllable still being typed.
    */
    Engine.prototype.lattice = function (letters, open) {
        var lattice = letters.map(function () { return []; });
        for (var from = 0; from < letters.length; from++) {
            if (!letters[from].char) {
                continue;
            }
            var text = "", mark = 0;
            for (var to = from + 1; to <= letters.length && to - from <= MAX_SPELLING; to++) {
                var letter = letters[to - 1];
                if (!letter.char) {
                    break;
                }
                text += letter.char;
                mark = mark || letter.mark;
                var alts = this.alternatives(text, letter, mark, open && to === letters.length);
                if (alts.length > 0) {
                    lattice[from].push({ to: to, alts: alts });
                }
                if (letter.tone || letter.boundary) {
                    break;
                }
            }
        }
        return lattice;
    };

    Engine.prototype.alternatives = function (text, letter, mark, last) {
        var alts = new Map();
        function add(r, extra) {
            var cost = r.cost + extra;
            if (cost > MAX_COST) {
                return;
            }
            var tone = letter.tone;
            if (!tone) {
                if (mark === MACRON) {
                    tone = 1;
                } else if (mark === GRAVE) {
                    tone = r.low ? 4 : 1;
                } else if (mark === ACUTE) {
                    tone = r.low ? 5 : 2;
                }
            }
            var key = r.low ? r.syllable + "h" : r.syllable;
            var current = alts.get(key);
            if (current && current.cost <= cost) {
                return;
            }
            alts.set(key, { syllable: r.syllable, cost: cost, tone: tone, low: r.low });
        }
        var exact = this.spellings.get(text), spellings = this.spellings;
        if (exact) {
            exact.forEach(function (r) { add(r, 0); });
        } else if (this.fuzzy.typos && text.length >= 2) {
            //A slip of the finger, where what was typed spells nothing
            this.typoNeighbours(text).forEach(function (cost, neighbour) {
                var readings = spellings.get(neighbour);
                if (readings) {
                    readings.forEach(function (r) { add(r, cost); });
                }
            });
        }
        if (last && !letter.tone && !letter.boundary) {
            this.complete(text).forEach(function (r) { add(r, 0); });
        }
        return Array.from(alts.values()).sort(function (a, b) { return a.cost - b.cost; });
    };

    Engine.prototype.toneCost = function (tone, alt) {
        if (alt.tone) {
            if (tone === alt.tone) {
                return 0;
            }
            if (!this.fuzzy.tones) {
                return Infinity;
            }
            return NEAR_TONES[tone + "" + alt.tone] ? 0.3 : 0.9;
        }
        return alt.low && tone < 4 ? 0.5 : 0;
    };

    //The dictionary words that start at a letter: [{entry, to, cost}]
    Engine.prototype.matchesFrom = function (lattice, start) {
        var self = this, dict = this.dict, matches = [], path = [];
        function walk(position, key, cost) {
            if (position >= lattice.length) {
                return;
            }
            var edges = lattice[position];
            for (var e = 0; e < edges.length; e++) {
                var to = edges[e].to, alts = edges[e].alts;
                for (var a = 0; a < alts.length; a++) {
                    var nextKey = key === "" ? alts[a].syllable : key + " " + alts[a].syllable;
                    var node = dict.nodes.get(nextKey);
                    if (!node) {
                        continue;
                    }
                    var nextCost = cost + alts[a].cost;
                    if (nextCost > MAX_COST) {
                        continue;
                    }
                    path.push(alts[a]);
                    var entries = node.lines ? dict.entries(node) : [];
                    for (var i = 0; i < entries.length; i++) {
                        var total = nextCost, tones = entries[i].tones;
                        for (var j = 0; j < path.length && total <= MAX_COST; j++) {
                            total += self.toneCost(tones.charCodeAt(j) - 48, path[j]);
                        }
                        if (total <= MAX_COST) {
                            matches.push({ entry: entries[i], to: to, cost: total });
                        }
                    }
                    if (node.more && path.length < MAX_WORD_SYLLABLES && to < lattice.length) {
                        walk(to, nextKey, nextCost);
                    }
                    path.pop();
                }
            }
        }
        walk(start, "", 0);
        return matches;
    };

    //The last word of the text before the input the dictionary has followers for
    Engine.prototype.lastWord = function (context) {
        var chars = Array.from(context || "");
        for (var length = Math.min(6, chars.length); length >= 1; length--) {
            var word = chars.slice(chars.length - length).join("");
            if (this.dict.hasFollowers(word)) {
                return word;
            }
        }
        return "";
    };

    //The places whose name in letters is what was typed, or starts with it
    Engine.prototype.namesFor = function (letters, consumed) {
        var exact = [], partial = [];
        function name(word) {
            return { text: word, reading: "", consumed: consumed, fuzzy: false, words: [word] };
        }
        if (letters.length < 3) {
            return { exact: exact, partial: partial };
        }
        exact = (this.dict.names.get(letters) || []).map(name);
        if (letters.length >= MIN_NAME_PREFIX) {
            for (var entry of this.dict.names) {
                if (entry[0].length > letters.length && entry[0].startsWith(letters)) {
                    partial = partial.concat(entry[1].map(name));
                }
                if (partial.length >= 3) {
                    break;
                }
            }
        }
        return { exact: exact, partial: partial.slice(0, 3) };
    };

    /*
        convert(input, options) -> {names, sentence, candidates}, each
        candidate {text, reading, consumed, fuzzy, words}: consumed is how many
        characters of the input it uses up.

        options: scheme ("auto"), fuzzy, limit (200), context (the text before
        the input), learned (word -> times picked)
    */
    Engine.prototype.convert = function (input, options) {
        options = options || {};
        var limit = options.limit > 0 ? options.limit : 200;
        var dict = this.dict, self = this;
        this.configure(options.scheme || "auto", options.fuzzy || ALL_FUZZY);
        var chars = Array.from(input);
        var letters = readLetters(chars);
        var first = letters.findIndex(function (l) { return l.char; });
        if (first < 0) {
            return { names: [], sentence: null, candidates: [] };
        }
        //A long paste is read a part at a time, cut after a syllable where one
        //can be told apart, so typing stays quick
        var cutoff = chars.length;
        if (letters.length > MAX_LETTERS) {
            var cut = MAX_LETTERS;
            for (var c = MAX_LETTERS; c > MAX_LETTERS / 2; c--) {
                if (letters[c - 1].boundary || letters[c - 1].tone) {
                    cut = c;
                    break;
                }
            }
            cutoff = letters[cut].start;
            letters = letters.slice(0, cut);
        }
        var n = letters.length;
        var lattice = this.lattice(letters, cutoff === chars.length);
        function consumedAt(to) {
            return to < n ? letters[to].start : cutoff;
        }
        //Characters before the first letter go out with whatever is picked first
        var lead = chars.slice(0, letters[first].start).filter(function (ch) { return !SEPARATOR.test(ch); }).join("");
        var previous = this.lastWord(options.context);
        function pairBonus(before, word) {
            return before === "" ? 0 : dict.follower(before, word);
        }
        function learnedBonus(word) {
            var times = options.learned ? options.learned(word) : 0;
            return times ? Math.min(MAX_LEARNED, 1.2 * Math.log(1 + times)) : 0;
        }
        //What each word costs in a sentence: -ln of its probability, less a
        //bonus per extra syllable and for words picked before, plus fuzziness
        function step(m) {
            return LN_TOTAL - m.entry.score / 3.5 - WORD_BONUS * (m.entry.tones.length - 1) +
                FUZZY_WEIGHT * m.cost - learnedBonus(m.entry.word);
        }

        //The words starting at each letter, and the best cost of reading
        //everything from there to the end: how well a candidate fits the rest
        var matches = new Array(n), rest = new Array(n + 1).fill(Infinity);
        rest[n] = 0;
        var position, i;
        for (position = n - 1; position >= first; position--) {
            matches[position] = this.matchesFrom(lattice, position);
            rest[position] = rest[position + 1] + (letters[position].char ? LITERAL_COST : 0);
            for (i = 0; i < matches[position].length; i++) {
                matches[position][i].step = step(matches[position][i]);
                rest[position] = Math.min(rest[position], matches[position][i].step + rest[matches[position][i].to]);
            }
        }

        //Candidates for the start, by the best sentence each one begins and how
        //likely it is after the text before it. One per word.
        var best = new Map();
        matches[first].forEach(function (m) {
            var total = m.step - pairBonus(previous, m.entry.word) + rest[m.to];
            var current = best.get(m.entry.word);
            if (!current || current.total > total) {
                best.set(m.entry.word, { m: m, total: total });
            }
        });
        var candidates = Array.from(best.values())
            .sort(function (a, b) { return a.total - b.total; })
            .slice(0, limit)
            .map(function (b) {
                return {
                    text: lead + b.m.entry.word,
                    reading: b.m.entry.reading,
                    consumed: consumedAt(b.m.to),
                    fuzzy: b.m.cost > 0,
                    words: [b.m.entry.word]
                };
            });

        //The sentence: a beam search from the start
        var beams = [];
        for (i = 0; i <= n; i++) {
            beams.push(new Map());
        }
        beams[first].set(previous, { cost: 0, word: previous, match: null, from: -1, back: null });
        function offer(at, state) {
            var current = beams[at].get(state.word);
            if (!current || current.cost > state.cost) {
                beams[at].set(state.word, state);
            }
        }
        for (position = first; position < n; position++) {
            var states = Array.from(beams[position].values())
                .sort(function (a, b) { return a.cost - b.cost; })
                .slice(0, BEAM_WIDTH);
            if (states.length === 0) {
                continue;
            }
            //The cheapest few words for each place they end
            var byEnd = new Map(), tried = [];
            matches[position].forEach(function (m) {
                var list = byEnd.get(m.to);
                if (!list) {
                    byEnd.set(m.to, list = []);
                }
                list.push(m);
            });
            byEnd.forEach(function (list) {
                list.sort(function (a, b) { return a.step - b.step; });
                tried = tried.concat(list.slice(0, WORDS_PER_STEP));
            });
            var pass = letters[position].char ? LITERAL_COST : 0;
            for (var si = 0; si < states.length; si++) {
                var state = states[si];
                for (i = 0; i < tried.length; i++) {
                    var word = tried[i].entry.word;
                    offer(tried[i].to, {
                        cost: state.cost + tried[i].step - pairBonus(state.word, word),
                        word: word, match: tried[i], from: position, back: state
                    });
                }
                offer(position + 1, { cost: state.cost + pass, word: "", match: null, from: position, back: state });
            }
        }
        var end = null;
        beams[n].forEach(function (state) {
            if (!end || state.cost < end.cost) {
                end = state;
            }
        });
        var sentence = { text: lead, reading: "", consumed: cutoff, fuzzy: false, words: [] };
        var parts = [], unread = false, readings = [];
        for (var at = end; at && at.from >= 0; at = at.back) {
            parts.unshift(at);
        }
        parts.forEach(function (state) {
            if (state.match) {
                sentence.text += state.match.entry.word;
                sentence.words.push(state.match.entry.word);
                readings.push(state.match.entry.reading);
                sentence.fuzzy = sentence.fuzzy || state.match.cost > 0;
            } else {
                var l = letters[state.from];
                sentence.text += chars.slice(l.start, l.end).join("");
                sentence.fuzzy = true;
                unread = unread || !!l.char;
            }
        });
        sentence.reading = readings.join(" ");

        //Names typed in letters (Mong Kok, Tokyo)
        var typed = chars.slice(letters[first].start, cutoff).join("").normalize("NFD").toLowerCase().replace(/[^a-z]/g, "");
        var names = self.namesFor(typed, cutoff);
        var shown = new Set(names.exact.map(function (c) { return c.text; }));
        var list = candidates.filter(function (c) { return !shown.has(c.text) || c.consumed !== cutoff; });
        //Names that begin with what was typed go after the first two candidates
        var insert = names.partial.filter(function (name) {
            return !shown.has(name.text) && !list.some(function (c) { return c.text === name.text; });
        });
        list.splice.apply(list, [Math.min(2, list.length), 0].concat(insert));

        //Only offer the sentence when it reads every letter. When it is one of
        //the candidates (a single word), that candidate goes first instead.
        var same = list.findIndex(function (c) { return c.text === sentence.text && c.consumed === sentence.consumed; });
        if (same > 0 && !unread) {
            list.unshift(list.splice(same, 1)[0]);
        }
        return {
            names: names.exact,
            sentence: parts.length > 0 && !unread && same < 0 && !shown.has(sentence.text) ? sentence : null,
            candidates: list
        };
    };

    //Converts all of the input: a typed name, the sentence, or the first
    //candidate again and again. options as for convert.
    Engine.prototype.convertAll = function (input, options) {
        var out = "", rest = Array.from(input);
        options = options || {};
        for (var guard = 0; guard < 200; guard++) {
            if (rest.join("").replace(/'/g, "").trim() === "") {
                break;
            }
            var c = this.convert(rest.join(""), Object.assign({}, options, { limit: 1, context: (options.context || "") + out }));
            var pick = c.names[0] || c.sentence || c.candidates[0];
            if (!pick) {
                return out + rest.join("");
            }
            out += pick.text;
            rest = rest.slice(pick.consumed);
        }
        return out;
    };

    var api = { Dictionary: Dictionary, Engine: Engine, ALL_FUZZY: ALL_FUZZY };
    global.JyutpingEngine = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
