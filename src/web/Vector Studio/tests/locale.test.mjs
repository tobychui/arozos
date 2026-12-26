/*
    Vector Studio - every text of the interface has to be in the locale file,
    in every language
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, done } from "./check.mjs";
import { words, ROOT } from "./words.mjs";

const file = JSON.parse(readFileSync(join(ROOT, "locale", "vectorstudio.json"), "utf8")), used = words();
const none = function (name, list) { check(name, !list.length, list.slice(0, 10).join(" | ")); };
const marks = function (t) { return (t.match(/%\d/g) || []).sort().join() + /\.\.\.$/.test(t); };

check("the scan finds the texts", used.size > 700, used.size);
check("six languages", Object.keys(file.keys).join() === "zh-tw,zh-hk,zh-cn,en-us,ja-jp,ko-kr", Object.keys(file.keys).join());
Object.keys(file.keys).forEach(function (lang) {
    const k = file.keys[lang], s = k.strings;
    check(lang + ": name", k.name && k.fwtitle);
    if (lang === "en-us") { return; }
    none(lang + ": missing", Array.from(used).filter(function (t) { return !s[t]; }));
    none(lang + ": no longer used", Object.keys(s).filter(function (t) { return !used.has(t); }));
    none(lang + ": placeholders differ", Object.keys(s).filter(function (t) { return marks(t) !== marks(s[t]); }));
});
done("languages");
