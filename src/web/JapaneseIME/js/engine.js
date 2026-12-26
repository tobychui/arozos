/*
    Japanese IME - kana in, words out

    Dictionary   Mozc's word list and connection costs (see dict/NOTICE.txt),
                 compiled by scripts/imedict, whose README.md describes the file
    Engine       convert() the likeliest words for a row of kana, in clauses
                 candidates() every way to write one clause, best first
                 predict() words that begin with some kana

    A word has a cost, and so has every pair of word classes next to each
    other; the row of words with the smallest sum wins. Costs are in units of
    64 of Mozc's.
*/

(function (global) {
    "use strict";

    var Kana = global.JapaneseKana || (typeof require !== "undefined" ? require("./kana.js") : null);

    var CONTENT = 0, FUNCTION = 1, SUFFIX = 2, PREFIX = 3, NUMBER = 4, SYMBOL = 5, SURU = 6;
    //Places in the list of special classes, see specialWords in imedict
    var S_NOUN = 0, S_NUMBER = 1, S_COMMA = 2, S_PERIOD = 3, S_OPEN = 4, S_CLOSE = 5, S_SYMBOL = 6;
    var LONGEST = 24;               //kana of the longest reading
    var WORDS_PER_READING = 80;     //how many ways to write it take part in a sentence
    var UNKNOWN_COST = 190;         //a kana that stands for itself
    var LITERAL_COST = 40;          //letters
    var LOOSE_COST = 12;            //a particle or an ending with nothing before it

    function kanaByte(c) {
        var code = c.charCodeAt(0);
        return code >= 0x3041 && code <= 0x3096 ? code - 0x3040 : c === "ー" ? 0x60 : 0;
    }

    function Dictionary() {
        this.readings = 0;
    }

    Dictionary.prototype.parse = function* (data) {
        if (data.byteOffset % 2 !== 0) {
            data = data.slice();
        }
        var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (String.fromCharCode(data[0], data[1], data[2], data[3]) !== "AJD2") {
            throw new Error("Not a Japanese dictionary");
        }
        var at = 4, head = [], i;
        for (i = 0; i < 9; i++, at += 4) {
            head.push(view.getUint32(at, true));
        }
        var nReadings = head[0], nEntries = head[1], nPairs = head[2], nLeft = head[3], nRight = head[4];
        function bytes(n) {
            at += n;
            if (at > data.length) {
                throw new Error("The Japanese dictionary is cut short");
            }
            return data.subarray(at - n, at);
        }
        function shorts(n) {
            var out = new Uint16Array(n);
            for (var j = 0; j < n; j++, at += 2) {
                out[j] = view.getUint16(at, true);
            }
            return out;
        }
        this.special = [];
        for (i = 0; i < head[8]; i++) {
            this.special.push({ left: view.getUint16(at, true), right: view.getUint16(at + 2, true) });
            at += 4;
        }
        this.lefts = nLeft;
        this.pairLeft = shorts(nPairs);
        this.pairRight = shorts(nPairs);
        this.leftClass = bytes(nLeft);
        this.rightClass = bytes(nRight);
        this.matrix = bytes(nLeft * nRight);
        var prefix = bytes(nReadings), suffixLength = bytes(nReadings), suffix = bytes(head[5]), count = bytes(nReadings);
        this.pairLow = bytes(nEntries);
        this.pairHigh = bytes(nEntries);
        this.cost = bytes(nEntries);
        this.code = bytes(nEntries);
        var textLength = bytes(nEntries);
        this.textLow = bytes(head[6]);
        this.textHigh = bytes(head[6]);
        yield;

        //Where every reading, its words and their texts begin
        var keyAt = new Uint32Array(nReadings + 1), entryAt = new Uint32Array(nReadings + 1);
        for (i = 0; i < nReadings; i++) {
            keyAt[i + 1] = keyAt[i] + prefix[i] + suffixLength[i];
            entryAt[i + 1] = entryAt[i] + count[i];
        }
        yield;
        var keys = new Uint8Array(keyAt[nReadings]), from = 0;
        for (i = 0; i < nReadings; i++) {
            var to = keyAt[i], before = i > 0 ? keyAt[i - 1] : 0, j;
            for (j = 0; j < prefix[i]; j++) {
                keys[to++] = keys[before + j];
            }
            for (j = 0; j < suffixLength[i]; j++) {
                keys[to++] = suffix[from++];
            }
            if (i % 100000 === 99999) {
                yield;
            }
        }
        yield;
        var textAt = new Uint32Array(nEntries + 1);
        for (i = 0; i < nEntries; i++) {
            textAt[i + 1] = textAt[i] + textLength[i];
        }
        this.keyAt = keyAt;
        this.entryAt = entryAt;
        this.keys = keys;
        this.textAt = textAt;
        this.readings = nReadings;
    };

    /*
        Readings are sorted, so those that begin alike are next to each other.
        Of the readings from lo to hi, alike in their first depth kana, narrow()
        gives those with this kana next.
    */
    Dictionary.prototype.narrow = function (lo, hi, depth, byte) {
        var keys = this.keys, keyAt = this.keyAt;
        function bound(a, b, limit) {
            while (a < b) {
                var mid = (a + b) >> 1, start = keyAt[mid] + depth;
                if ((start < keyAt[mid + 1] ? keys[start] : 0) < limit) {
                    a = mid + 1;
                } else {
                    b = mid;
                }
            }
            return a;
        }
        var first = bound(lo, hi, byte);
        return [first, bound(first, hi, byte + 1)];
    };

    //The range of readings beginning with some kana, or null
    Dictionary.prototype.range = function (reading) {
        var range = [0, this.readings];
        for (var i = 0; i < reading.length; i++) {
            var byte = kanaByte(reading[i]);
            range = byte ? this.narrow(range[0], range[1], i, byte) : [0, 0];
            if (range[0] >= range[1]) {
                return null;
            }
        }
        return range;
    };

    Dictionary.prototype.readingAt = function (index) {
        var out = "";
        for (var i = this.keyAt[index]; i < this.keyAt[index + 1]; i++) {
            out += this.keys[i] === 0x60 ? "ー" : String.fromCharCode(0x3040 + this.keys[i]);
        }
        return out;
    };

    //How a word is written: see surfaceCode in imedict
    Dictionary.prototype.textOf = function (entry, reading) {
        var code = this.code[entry];
        if (code < 2) {
            return code === 0 ? reading : Kana.katakana(reading);
        }
        var out = "";
        for (var i = this.textAt[entry]; i < this.textAt[entry + 1]; i++) {
            out += String.fromCharCode(this.textLow[i] | this.textHigh[i] << 8);
        }
        return code === 2 ? out : out + reading.slice(-(code - 2));
    };

    /*
        A unit is one character of what was typed: {text, typed, literal}.
        Digits, letters and marks are literal, everything else is kana.
    */
    function kindOf(unit) {
        if (!unit.literal && kanaByte(unit.text)) {
            return "kana";
        }
        return /[0-9０-９]/.test(unit.text) ? "number" : /[a-zA-Zａ-ｚＡ-Ｚ]/.test(unit.text) ? "latin" : "mark";
    }

    function markClass(text) {
        return /[、，,]/.test(text) ? S_COMMA : /[。．.！？!?…]/.test(text) ? S_PERIOD :
            /[「『（(【《〈［｛]/.test(text) ? S_OPEN : /[」』）)】》〉］｝]/.test(text) ? S_CLOSE : S_SYMBOL;
    }

    /*
        learned: {get(word)} with words as "reading|text", and a version that
        changes with them.
    */
    function Engine(dict, learned) {
        this.dict = dict;
        this.setLearned(learned);
    }

    Engine.prototype.setLearned = function (learned) {
        this.learned = learned || null;
        this.learnedVersion = -1;
        this.learnedWords = new Map();
    };

    //The learned words by reading
    Engine.prototype.learnedOf = function (reading) {
        var learned = this.learned, words = this.learnedWords;
        if (learned && learned.version !== this.learnedVersion) {
            words.clear();
            learned.words.forEach(function (times, key) {
                var cut = key.indexOf("|");
                if (cut > 0) {
                    var list = words.get(key.slice(0, cut)) || [];
                    list.push({ text: key.slice(cut + 1), times: times });
                    words.set(key.slice(0, cut), list);
                }
            });
            this.learnedVersion = learned.version;
        }
        return words.get(reading);
    };

    //The words of a reading, given its place in the dictionary (or -1)
    Engine.prototype.wordsOf = function (reading, index, limit) {
        var dict = this.dict, out = [], picked = this.learnedOf(reading), best = 255;
        if (index >= 0) {
            var from = dict.entryAt[index], to = Math.min(dict.entryAt[index + 1], from + (picked ? 255 : limit));
            best = dict.cost[from];
            for (var e = from; e < to; e++) {
                var pair = dict.pairLow[e] | dict.pairHigh[e] << 8;
                out.push({ reading: reading, entry: e, text: null, left: dict.pairLeft[pair], right: dict.pairRight[pair], cost: dict.cost[e] });
            }
        }
        if (picked) {
            picked.forEach(function (word) {
                var lead = 10 + Math.min(word.times, 10) * 2, known = false;
                out.forEach(function (w) {
                    if (dict.textOf(w.entry, reading) === word.text) {
                        w.cost = Math.max(0, Math.min(w.cost, best) - lead);
                        known = true;
                    }
                });
                if (!known) {
                    var noun = dict.special[S_NOUN];
                    out.push({ reading: reading, entry: -1, text: word.text, left: noun.left, right: noun.right, cost: Math.max(0, Math.min(best, 90) - lead) });
                }
            });
        }
        return out;
    };

    Engine.prototype.textOf = function (word) {
        if (word.text === null) {
            word.text = this.dict.textOf(word.entry, word.reading);
        }
        return word.text;
    };

    //Every word that fits somewhere between two places, by where it starts
    Engine.prototype.lattice = function (units, from, to) {
        var dict = this.dict, starting = [], self = this;
        for (var i = from; i < to; i++) {
            var words = [], kind = kindOf(units[i]);
            if (kind === "kana") {
                var range = [0, dict.readings], reading = "", longest = 0;
                for (var len = 1; len <= LONGEST && i + len <= to && kindOf(units[i + len - 1]) === "kana"; len++) {
                    reading += units[i + len - 1].text;
                    var index = -1;
                    if (range[0] < range[1]) {
                        range = dict.narrow(range[0], range[1], len - 1, kanaByte(reading[len - 1]));
                        if (range[0] < range[1] && dict.keyAt[range[0] + 1] - dict.keyAt[range[0]] === len) {
                            index = range[0];
                        }
                    }
                    if (index >= 0 || self.learnedOf(reading)) {
                        self.wordsOf(reading, index, WORDS_PER_READING).forEach(function (word) {
                            word.start = i;
                            word.end = i + len;
                            words.push(word);
                        });
                        longest = len;
                    }
                }
                words.push(special(i, i + 1, S_NOUN, UNKNOWN_COST));
            } else if (kind === "mark") {
                words.push(special(i, i + 1, markClass(units[i].text), 0));
            } else {
                //Digits in a row, or letters in a row
                var end = i + 1;
                while (end < to && kindOf(units[end]) === kind) {
                    end++;
                }
                words.push(special(i, end, kind === "number" ? S_NUMBER : S_NOUN, kind === "number" ? 0 : LITERAL_COST));
            }
            starting[i] = words;
        }
        function special(start, end, which, cost) {
            var text = units.slice(start, end).map(function (u) { return u.text; }).join("");
            return {
                reading: text, entry: -1, text: text, cost: cost, start: start, end: end, plain: true,
                left: dict.special[which].left, right: dict.special[which].right
            };
        }
        return starting;
    };

    //The cheapest way to every word, from the left
    Engine.prototype.forward = function (starting, from, to, leftContext) {
        var dict = this.dict, matrix = dict.matrix, lefts = dict.lefts, ending = [];
        for (var p = from; p <= to; p++) {
            ending[p] = [];
        }
        ending[from].push({ right: leftContext, total: 0, start: -1, previous: null });
        for (p = from; p < to; p++) {
            var before = ending[p], cheapest = new Map();
            if (before.length === 0) {
                continue;
            }
            starting[p].forEach(function (word) {
                var link = cheapest.get(word.left);
                if (!link) {
                    link = { cost: Infinity, node: null };
                    for (var b = 0; b < before.length; b++) {
                        var cost = before[b].total + matrix[before[b].right * lefts + word.left];
                        if (cost < link.cost) {
                            link.cost = cost;
                            link.node = before[b];
                        }
                    }
                    if (p === from && leftContext === 0 && (dict.leftClass[word.left] === FUNCTION || dict.leftClass[word.left] === SUFFIX)) {
                        link.cost += LOOSE_COST;
                    }
                    cheapest.set(word.left, link);
                }
                word.total = link.cost + word.cost;
                word.previous = link.node;
                ending[word.end].push(word);
            });
        }
        return ending;
    };

    Engine.prototype.connection = function (right, left) {
        return this.dict.matrix[right * this.dict.lefts + left];
    };

    function joins(dict, previous, word) {
        if (!previous) {
            return false;
        }
        var left = dict.leftClass[word.left], right = dict.rightClass[previous.right];
        if (right === SYMBOL || left === SYMBOL) {
            return false;
        }
        return left === FUNCTION || left === SUFFIX || right === PREFIX || (left === NUMBER && right === NUMBER) ||
            (left === SURU && right === CONTENT) || (word.plain && previous.plain);
    }

    /*
        The likeliest words for units[from..to], as clauses: a word with the
        particles and endings after it. {from, to, words, text}
        options.left / right: the word classes around it, 0 for none.
    */
    Engine.prototype.convert = function (units, options) {
        options = options || {};
        var from = options.from || 0, to = options.to === undefined ? units.length : options.to;
        if (from >= to) {
            return [];
        }
        var ending = this.forward(this.lattice(units, from, to), from, to, options.left || 0);
        var best = null, cost = Infinity, self = this;
        ending[to].forEach(function (word) {
            var total = word.total + self.connection(word.right, options.right || 0);
            if (total < cost) {
                cost = total;
                best = word;
            }
        });
        var words = [];
        for (; best && best.start >= 0; best = best.previous) {
            words.unshift(best);
        }
        var clauses = [];
        words.forEach(function (word, i) {
            var text = self.textOf(word);
            if (joins(self.dict, words[i - 1], word)) {
                var last = clauses[clauses.length - 1];
                last.words.push(word);
                last.text += text;
                last.to = word.end;
            } else {
                clauses.push({ from: word.start, to: word.end, words: [word], text: text });
            }
        });
        return clauses;
    };

    //A heap of partial sentences, the cheapest on top
    function Heap() {
        this.items = [];
    }
    Heap.prototype.push = function (item) {
        var a = this.items, i = a.push(item) - 1;
        while (i > 0) {
            var up = (i - 1) >> 1;
            if (a[up].cost <= item.cost) {
                break;
            }
            a[i] = a[up];
            i = up;
        }
        a[i] = item;
    };
    Heap.prototype.pop = function () {
        var a = this.items, top = a[0], last = a.pop();
        if (a.length > 0) {
            var i = 0;
            for (;;) {
                var child = 2 * i + 1;
                if (child >= a.length) {
                    break;
                }
                if (child + 1 < a.length && a[child + 1].cost < a[child].cost) {
                    child++;
                }
                if (a[child].cost >= last.cost) {
                    break;
                }
                a[i] = a[child];
                i = child;
            }
            a[i] = last;
        }
        return top;
    };

    /*
        Ways to write units[from..to], best first: {text, words}. The search
        runs back from the end and always takes up the sentence that can still
        become the cheapest, so results come in order.
    */
    Engine.prototype.ways = function (units, from, to, left, right, limit) {
        var ending = this.forward(this.lattice(units, from, to), from, to, left), self = this;
        var heap = new Heap(), out = [], seen = new Set();
        ending[to].forEach(function (word) {
            var cost = self.connection(word.right, right);
            heap.push({ cost: word.total + cost, after: cost, word: word, next: null });
        });
        for (var steps = 0; heap.items.length > 0 && out.length < limit && steps < 4000; steps++) {
            var path = heap.pop();
            if (path.word.start < 0) {
                var words = [], text = "";
                for (var p = path.next; p; p = p.next) {
                    words.push(p.word);
                    text += this.textOf(p.word);
                }
                if (!seen.has(text)) {
                    seen.add(text);
                    out.push({ text: text, words: words });
                }
                continue;
            }
            var after = path.after + path.word.cost;
            ending[path.word.start].forEach(function (before) {
                var cost = after + self.connection(before.right, path.word.left);
                heap.push({ cost: before.total + cost, after: cost, word: before, next: path });
            });
        }
        return out;
    };

    /*
        The candidates of a clause: the likeliest ways, then every word of the
        dictionary with this reading.
    */
    Engine.prototype.candidates = function (units, from, to, left, right) {
        var out = this.ways(units, from, to, left || 0, right || 0, 24);
        var seen = new Set(out.map(function (c) { return c.text; }));
        var reading = units.slice(from, to).map(function (u) { return u.text; }).join("");
        var range = this.dict.range(reading), self = this;
        if (range && this.dict.keyAt[range[0] + 1] - this.dict.keyAt[range[0]] === reading.length) {
            this.wordsOf(reading, range[0], 255).forEach(function (word) {
                word.start = from;
                word.end = to;
                var text = self.textOf(word);
                if (!seen.has(text)) {
                    seen.add(text);
                    out.push({ text: text, words: [word] });
                }
            });
        }
        return out;
    };

    /*
        Words that begin with some kana and go on: {text, reading, left, right}.
        next(kana) says whether a kana may follow, for letters still waiting.
    */
    Engine.prototype.predict = function (reading, limit, next) {
        var dict = this.dict, range = this.dict.range(reading), found = [], seen = new Set(), self = this;
        this.learnedOf(reading);
        this.learnedWords.forEach(function (words, long) {
            if (long.length > reading.length && long.indexOf(reading) === 0 && (!next || next(long[reading.length]))) {
                words.forEach(function (w) { found.push({ cost: -w.times, reading: long, text: w.text, entry: -1 }); });
            }
        });
        if (range) {
            //The best few, kept in a short sorted list
            var best = [], size = limit * 3;
            for (var i = range[0]; i < range[1]; i++) {
                var length = dict.keyAt[i + 1] - dict.keyAt[i], extra = length - reading.length;
                if (extra === 0) {
                    continue;
                }
                var cost = dict.cost[dict.entryAt[i]] + extra * 5;
                if (best.length === size && cost >= best[size - 1].cost) {
                    continue;
                }
                if (next && !next(dict.readingAt(i)[reading.length])) {
                    continue;
                }
                var at = best.length;
                while (at > 0 && best[at - 1].cost > cost) {
                    at--;
                }
                best.splice(at, 0, { cost: cost, index: i });
                best.length = Math.min(best.length, size);
            }
            best.forEach(function (b) {
                var long = dict.readingAt(b.index), entry = dict.entryAt[b.index];
                found.push({ cost: b.cost, reading: long, text: dict.textOf(entry, long), entry: entry });
            });
        }
        found.sort(function (a, b) { return a.cost - b.cost; });
        return found.filter(function (f) {
            var fresh = !seen.has(f.text);
            seen.add(f.text);
            return fresh;
        }).slice(0, limit).map(function (f) {
            var pair = f.entry >= 0 ? dict.pairLow[f.entry] | dict.pairHigh[f.entry] << 8 : -1;
            return {
                text: f.text, reading: f.reading,
                right: pair >= 0 ? dict.pairRight[pair] : self.dict.special[S_NOUN].right
            };
        });
    };

    //The class after a number typed right before, so that 人 follows 3
    Engine.prototype.numberContext = function () {
        return this.dict.special[S_NUMBER].right;
    };

    var api = { Dictionary: Dictionary, Engine: Engine, kindOf: kindOf, CONTENT: CONTENT };
    global.JapaneseEngine = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
