/*
    Cangjie and Quick - codes in, characters out

    Dictionary   the code tables of the third and the fifth generation (see
                 dict/NOTICE.txt), compiled by scripts/imedict, whose README.md
                 describes the file. Quick has no table of its own: its codes
                 are the first and the last letter of the Cangjie codes.
    rootsOf()    "hqi" -> "竹手戈", how people read a code

    Both input methods load this file, so it may run twice in a page.
*/

(function (global) {
    "use strict";

    var ROOTS = "日月金木水火土竹戈十大中一弓人心手口尸廿山女田難卜重";
    var WILDCARD = "*";
    //Characters a code with a wildcard may find
    var MAX_MATCHES = 270;
    //Characters nobody counted: those most fonts have come first
    var UNCOUNTED = 1e6;

    function rootsOf(code) {
        return code.replace(/[a-z]/g, function (letter) { return ROOTS[letter.charCodeAt(0) - 97]; });
    }

    //A code table: code -> its characters, the usual one first
    function Table() {
        this.codes = new Map();
        this.quick = null;
    }

    function Dictionary() {
        this.tables = { "3": new Table(), "5": new Table() };
        this.ranks = new Map();         //character -> how many are more common
    }

    //Reads the text of the dictionary file, giving way to the page now and then
    Dictionary.prototype.parse = function* (text) {
        var third = this.tables["3"].codes, fifth = this.tables["5"].codes;
        var at = 0, count = 0;
        while (at < text.length) {
            var end = text.indexOf("\n", at);
            if (end < 0) {
                end = text.length;
            }
            var first = text[at];
            if (first === "=") {
                var ranks = this.ranks;
                Array.from(text.slice(at + 1, end)).forEach(function (char, i) { ranks.set(char, i); });
            } else if (first !== "#" && end > at) {
                //<code> <characters of both> or <code> <of the third> <of the fifth>
                var fields = text.slice(at, end).split("\t");
                var last = fields.length > 2 ? fields[2] : fields[1];
                if (fields[1]) {
                    third.set(fields[0], fields[1]);
                }
                if (last) {
                    fifth.set(fields[0], last);
                }
            }
            at = end + 1;
            if (++count % 4000 === 0) {
                yield;
            }
        }
    };

    Dictionary.prototype.table = function (version) {
        return this.tables[version] || this.tables["3"];
    };

    Dictionary.prototype.rankOf = function (char) {
        var rank = this.ranks.get(char);
        if (rank !== undefined) {
            return rank;
        }
        var point = char.codePointAt(0);
        return UNCOUNTED + (point >= 0x20000 ? 2 : point >= 0x3400 && point < 0x4e00 ? 1 : 0);
    };

    //Common characters first; the others stay in the order they came in
    Dictionary.prototype.byRank = function (items) {
        var self = this;
        return items.map(function (item) {
            return { item: item, rank: self.rankOf(item.text) };
        }).sort(function (a, b) { return a.rank - b.rank; }).map(function (entry) { return entry.item; });
    };

    function toItems(characters) {
        return Array.from(characters || "").map(function (char) { return { text: char }; });
    }

    /*
        The characters of a Cangjie code: [{text}], with a wildcard in it
        [{text, code}], as those have codes of their own.
    */
    Dictionary.prototype.cangjie = function (code, version) {
        var codes = this.table(version).codes;
        if (code.indexOf(WILDCARD) < 0) {
            return toItems(codes.get(code));
        }
        var parts = code.split(WILDCARD), head = parts[0], tail = parts.slice(1).join("");
        if (head + tail === "") {
            return [];
        }
        var found = [], seen = new Set();
        codes.forEach(function (characters, other) {
            if (other.length >= head.length + tail.length && other.startsWith(head) && other.endsWith(tail)) {
                Array.from(characters).forEach(function (char) {
                    if (!seen.has(char)) {
                        seen.add(char);
                        found.push({ text: char, code: other });
                    }
                });
            }
        });
        return this.byRank(found).slice(0, MAX_MATCHES);
    };

    //The characters of a Quick code: [{text}]
    Dictionary.prototype.quick = function (code, version) {
        var table = this.table(version);
        if (!table.quick) {
            table.quick = this.buildQuick(table.codes);
        }
        var found = table.quick.get(code);
        if (typeof found === "string") {
            found = this.byRank(toItems(found));
            table.quick.set(code, found);
        }
        return found || [];
    };

    Dictionary.prototype.buildQuick = function (codes) {
        var lists = new Map();
        codes.forEach(function (characters, code) {
            //x in front tells two characters of one code apart. The code
            //without it is there too, and the one people know
            if (code[0] === "x" && code.length > 1) {
                return;
            }
            var short = code.length > 1 ? code[0] + code[code.length - 1] : code;
            var list = lists.get(short);
            if (!list) {
                lists.set(short, list = new Set());
            }
            Array.from(characters).forEach(function (char) { list.add(char); });
        });
        lists.forEach(function (list, short) { lists.set(short, Array.from(list).join("")); });
        return lists;
    };

    var api = global.CangjieEngine || { Dictionary: Dictionary, rootsOf: rootsOf, ROOTS: ROOTS, WILDCARD: WILDCARD };
    global.CangjieEngine = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
