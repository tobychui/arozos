/*
    Jyutping IME - Cantonese romanization

    How each Jyutping syllable is spelled in the systems people type, and the
    "lazy" and near miss pronunciations that should still find it.

    From romanization.ts of the Cantonese input tool by Alan Yeung
    (alanyeung.co/projects/tools/cantonese-input, github.com/yeungalan/HomePage-v5),
    by way of its Go port in Yueping IME.

    The dictionary is keyed by Jyutping. Everything typed is turned into
    Jyutping syllables through a spelling map: spelling -> the syllables it can
    stand for, each with a cost (0 for a regular spelling, more for a fuzzy
    one), so candidates can be ranked by how far they are from what was typed.
*/

(function (global) {
    "use strict";

    //The systems "auto" reads, in order. Jyutping wins ties.
    var SCHEMES = ["jyutping", "yale", "cpa", "lau", "hk"];

    //Jyutping initials, longest first so ng and gw win over n and g
    var INITIALS = ["ng", "gw", "kw", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "w", "z", "c", "s", "j"];

    //A syllable (no tone) as [initial, final]; syllabic m and ng have no initial
    function splitSyllable(syllable) {
        if (syllable === "m" || syllable === "ng") {
            return ["", syllable];
        }
        for (var i = 0; i < INITIALS.length; i++) {
            if (syllable.length > INITIALS[i].length && syllable.startsWith(INITIALS[i])) {
                return [INITIALS[i], syllable.slice(INITIALS[i].length)];
            }
        }
        return ["", syllable];
    }

    /*
        Spellings of Jyutping initials and finals in the other systems;
        anything not listed is spelled as in Jyutping. | separates spellings
        the system allows equally.
    */
    var TABLES = {
        jyutping: { initials: {}, finals: {} },
        //Yale: low tones (4, 5, 6) add an h after the vowel, see yaleLow
        yale: {
            initials: { z: "j", c: "ch", j: "y" },
            finals: { aa: "a", oe: "eu", oeng: "eung", oek: "euk", oet: "eut", eoi: "eui", eon: "eun", eot: "eut" }
        },
        //Cantonese Pinyin (the Education Bureau's), with entering tones 7, 8, 9
        cpa: {
            initials: { z: "dz", c: "ts" },
            finals: { aa: "a", eoi: "oey", eon: "oen", eot: "oet", yu: "y", yun: "yn", yut: "yt" }
        },
        //Sidney Lau
        lau: {
            initials: { z: "j", c: "ch", j: "y" },
            finals: {
                aa: "a", o: "oh", ou: "o", oe: "euh", oeng: "eung", oek: "euk", oet: "eut",
                eoi: "ui", eon: "un", eot: "ut", u: "oo", ui: "ooi", un: "oon", ut: "oot",
                yu: "ue", yun: "uen", yut: "uet"
            }
        },
        //Hong Kong government names (Tsim Sha Tsui) and chat spellings (mar, gum, jor)
        hk: {
            initials: { b: "p|b", d: "t|d", g: "k|g", gw: "kw", z: "ts|ch|j", c: "ch|ts", s: "s|sh", j: "y" },
            finals: {
                aa: "a|ah|ar|aa", aai: "ai|aai", aau: "au|ow|aau", aam: "am|aam", aan: "an|aan",
                aang: "ang|aang", aap: "ap|aap", aat: "at|aat", aak: "ak|aak", au: "au|ow",
                am: "am|um", an: "an|un", ap: "ap|up", at: "at|ut",
                e: "e|eh", ei: "ei|ee|i|ay|ey", i: "i|ee", ik: "ik|ick|ek",
                o: "o|oh|or", oi: "oi|oy", ou: "o|ou", oe: "eu|oe|ur",
                oeng: "eung|eong|ong", oek: "euk|eok", oet: "eut|ut",
                eoi: "ui|eui", eon: "un|eun", eot: "ut|eut",
                u: "u|oo", ui: "ui|ooi", un: "un|oon", ut: "ut|oot",
                yu: "u|ue|yu", yun: "uen|un|yun", yut: "uet|ut|yut",
                m: "m|mm|ng"
            }
        }
    };

    function alternatives(table, key) {
        return Object.prototype.hasOwnProperty.call(table, key) ? table[key].split("|") : [key];
    }

    //Hong Kong spellings that depend on initial and final together: Sze, Tsz,
    //Kwu, and no y before i and yu (Ip, Un)
    function hkSpecial(initial, final) {
        var out = [];
        if (final === "i" && initial === "s") {
            out.push("sz", "sze");
        }
        if (final === "i" && (initial === "z" || initial === "c")) {
            out.push("tsz", "tsze");
        }
        if (final === "u" && (initial === "g" || initial === "k")) {
            out.push("kwu");
        }
        if (initial === "j" && (final.startsWith("i") || final.startsWith("yu"))) {
            out = out.concat(alternatives(TABLES.hk.finals, final));
        }
        return out;
    }

    //Yale's low tone h, after the vowels and before any final consonant (sihk, leuhng, ngh)
    function yaleLow(spelling) {
        for (var start = 0; start < spelling.length; start++) {
            if ("aeiouy".indexOf(spelling[start]) < 0) {
                continue;
            }
            var rest = spelling.slice(start + 1);
            if (rest === "ng" || rest === "m" || rest === "n" || rest === "p" || rest === "t" || rest === "k") {
                return spelling.slice(0, start + 1) + "h" + rest;
            }
        }
        return spelling + "h";
    }

    //How a syllable can be spelled in a scheme: [{text, low}], low for Yale's tones 4 to 6
    function spellSyllable(syllable, scheme) {
        if (scheme === "jyutping") {
            return [{ text: syllable, low: false }];
        }
        var parts = splitSyllable(syllable);
        var table = TABLES[scheme];
        var out = [];
        alternatives(table.initials, parts[0]).forEach(function (i) {
            alternatives(table.finals, parts[1]).forEach(function (f) {
                //Initial y before a final that starts with y (Jyutping jyu is Yale yu)
                var text = i + f;
                if (text.startsWith("yy")) {
                    text = "y" + text.slice(2);
                }
                out.push({ text: text, low: false });
                if (scheme === "yale") {
                    out.push({ text: yaleLow(text), low: true });
                }
            });
        });
        if (scheme === "hk") {
            hkSpecial(parts[0], parts[1]).forEach(function (text) {
                out.push({ text: text, low: false });
            });
        }
        return out;
    }

    /*
        Fuzzy pronunciations: what someone might type for initial + final, by
        kind. Costs are lower for the direction people actually drift in
        (saying lei for nei is common; nei for lei much less so).
    */
    var RULES = {
        nl: function (initial, final) {
            if (initial === "n") {
                return [["l", final, 0.3]];
            }
            return initial === "l" ? [["n", final, 0.7]] : [];
        },
        ng: function (initial, final) {
            var out = [];
            if (initial === "ng") {
                out.push(["", final, 0.3]);
            }
            if (initial === "" && final !== "" && "aeiou".indexOf(final[0]) >= 0 && final !== "ng") {
                out.push(["ng", final, 0.5]);
            }
            if (initial === "" && final === "ng") {
                out.push(["", "m", 0.3]);
            }
            if (initial === "" && final === "m") {
                out.push(["", "ng", 0.15]);
            }
            return out;
        },
        gw: function (initial, final) {
            var cost = final.startsWith("o") ? 0.2 : 0.4;
            if (initial === "gw") {
                return [["g", final, cost]];
            }
            return initial === "kw" ? [["k", final, cost]] : [];
        },
        coda: function (initial, final) {
            if (final === "ng" || final === "m") {
                return [];
            }
            if (final.endsWith("ng")) {
                return [[initial, final.slice(0, -1), 0.4]];
            }
            if (final.endsWith("n")) {
                return [[initial, final + "g", 0.6]];
            }
            if (final.endsWith("k")) {
                return [[initial, final.slice(0, -1) + "t", 0.4]];
            }
            return final.endsWith("t") ? [[initial, final.slice(0, -1) + "k", 0.6]] : [];
        },
        vowels: function (initial, final) {
            var out = [];
            //Long and short a: faan / fan, gaai / gai
            if (final.length >= 3 && final.startsWith("aa")) {
                out.push([initial, final.slice(1), 0.5]);
            } else if (final.length >= 2 && final[0] === "a" && final[1] !== "a") {
                out.push([initial, "a" + final, 0.5]);
            }
            //o and ou: hou / ho
            if (final === "ou") {
                out.push([initial, "o", 0.6]);
            }
            if (final === "o") {
                out.push([initial, "ou", 0.6]);
            }
            //eo and oe the wrong way round: seoi / soei, loeng / leong
            if (final.startsWith("eo")) {
                out.push([initial, "oe" + final.slice(2), 0.4]);
            }
            if (final.startsWith("oe")) {
                out.push([initial, "eo" + final.slice(2), 0.4]);
            }
            //eoi like ui, and eu for oe
            if (final === "eoi") {
                out.push([initial, "ui", 0.6]);
            }
            if (final.startsWith("oe")) {
                out.push([initial, "eu" + final.slice(2), 0.6]);
            }
            //i and e before k and ng (sik / sek, ging / geng)
            if (final === "ik" || final === "ing") {
                out.push([initial, "e" + final.slice(1), 0.6]);
            }
            if (final === "ek" || final === "eng") {
                out.push([initial, "i" + final.slice(1), 0.6]);
            }
            //The y of yu left out after j: jyu, ju
            if (initial === "j" && final.startsWith("yu")) {
                out.push([initial, final.slice(1), 0.4]);
            }
            if (initial === "" && final.startsWith("yu")) {
                out.push(["j", final, 0.3]);
            }
            return out;
        }
    };
    var RULE_ORDER = ["nl", "ng", "gw", "coda", "vowels"];
    var MAX_VARIANT_COST = 1;

    //A syllable and its pronunciations within the enabled fuzzy kinds, one or
    //two rules applied (ngong, ong, on): Map syllable -> cost
    function syllableVariants(syllable, fuzzy) {
        var out = new Map([[syllable, 0]]);
        var rules = RULE_ORDER.filter(function (kind) { return fuzzy[kind]; });
        var parts = splitSyllable(syllable);
        var frontier = [[parts[0], parts[1], 0]];
        for (var round = 0; round < 2 && frontier.length > 0; round++) {
            var next = [];
            frontier.forEach(function (item) {
                rules.forEach(function (kind) {
                    RULES[kind](item[0], item[1]).forEach(function (v) {
                        var total = item[2] + v[2];
                        var text = v[0] + v[1];
                        if (total > MAX_VARIANT_COST || v[1] === "") {
                            return;
                        }
                        var current = out.get(text);
                        if (current !== undefined && current <= total) {
                            return;
                        }
                        out.set(text, total);
                        next.push([v[0], v[1], total]);
                    });
                });
            });
            frontier = next;
        }
        return out;
    }

    //Cost of another system's spelling in "auto", so Jyutping wins ties
    var AUTO_COST = { jyutping: 0, yale: 0.3, cpa: 0.3, lau: 0.3, hk: 0.4 };

    /*
        Map spelling -> [{syllable, cost, low}], cheapest first, for every
        syllable of the dictionary in the chosen system (or all of them).
    */
    function buildSpellingMap(syllables, choice, fuzzy) {
        var schemes = choice === "auto" ? SCHEMES : [choice];
        var best = new Map();
        syllables.forEach(function (syllable) {
            syllableVariants(syllable, fuzzy).forEach(function (variantCost, variant) {
                schemes.forEach(function (scheme) {
                    var schemeCost = choice === "auto" ? AUTO_COST[scheme] : 0;
                    spellSyllable(variant, scheme).forEach(function (sp) {
                        var cost = variantCost + schemeCost;
                        var readings = best.get(sp.text);
                        if (!readings) {
                            readings = new Map();
                            best.set(sp.text, readings);
                        }
                        var key = sp.low ? syllable + "h" : syllable;
                        var current = readings.get(key);
                        if (!current || current.cost > cost) {
                            readings.set(key, { syllable: syllable, cost: cost, low: sp.low });
                        }
                    });
                });
            });
        });
        var out = new Map();
        best.forEach(function (readings, text) {
            out.set(text, Array.from(readings.values()).sort(function (a, b) { return a.cost - b.cost; }));
        });
        return out;
    }

    var api = {
        SCHEMES: SCHEMES,
        splitSyllable: splitSyllable,
        spellSyllable: spellSyllable,
        syllableVariants: syllableVariants,
        buildSpellingMap: buildSpellingMap
    };
    global.JyutpingRomanization = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
