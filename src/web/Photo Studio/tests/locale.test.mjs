import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, ok, eq } from "./check.mjs";
import { words, ROOT } from "./words.mjs";

const text = readFileSync(join(ROOT, "locale", "photostudio.json"), "utf8"), L = JSON.parse(text).keys;
const LANGS = ["zh-tw", "zh-hk", "zh-cn", "ja-jp", "ko-kr"], marks = function (s) { return (s.match(/%\d/g) || []).sort().join(" "); };

test("every text of the interface is translated", function () {
    const miss = [];
    words().forEach(function (w) { LANGS.forEach(function (l) { const s = L[l].strings; if (!s[w] && !(/\.\.\.$/.test(w) && s[w.slice(0, -3)])) { miss.push(l + ": " + w); } }); });
    eq(miss, []);
});
test("all languages have the same texts", function () {
    ok(L["en-us"], "English is there");
    const keys = Object.keys(L["zh-tw"].strings).sort();
    ok(keys.length > 1000);
    LANGS.forEach(function (l) { eq(Object.keys(L[l].strings).sort(), keys, l); eq(L[l].fwtitle, "Photo Studio"); ok(!("fontFamily" in L[l]), "fonts are a setting of the system"); });
});
test("values keep their places", function () {
    LANGS.forEach(function (l) { Object.keys(L[l].strings).forEach(function (k) { const v = L[l].strings[k]; ok(v.trim(), l + ": " + k); eq(marks(v), marks(k), l + ": " + k); }); });
});
test("no emoji in the texts", function () { ok(!/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u.test(text)); });
