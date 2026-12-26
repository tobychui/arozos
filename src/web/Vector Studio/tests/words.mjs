// Every English text of the interface, read from the source code. The texts are the
// keys of locale/vectorstudio.json, so the locale test can tell what is missing.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EFFECTS } from "../js/core/fx.js";
import { HARMONIES } from "../js/core/color.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STR = '"(?:[^"\\\\\\n]|\\\\.)*"';

function files(dir) {
    return readdirSync(dir).flatMap(function (n) { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.js$/.test(n) ? [p] : []; });
}
// key names, fonts and lists of events are not translated
const KEYS = /^(Ctrl|Alt|Shift|Meta|Control|Escape|Enter|Tab|Home|End|Backspace|Arrow\w+|Left|Right|Up|Down|Aa)(\+.*)?$/;
const PLAIN = new Set(["INPUT", "TEXTAREA", "SELECT", "Arial", "Vector Studio", " - Vector Studio", "Vector Studio/backend/prefs.js"]);

export function words() {
    const out = new Set(), add = function (s) { if (/[A-Za-z]{2}/.test(s)) { out.add(s); } };
    files(join(ROOT, "js", "app")).forEach(function (f) {
        // comments hold examples, not texts; the names of fonts stay as they are
        const s = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/const (DEVICE|KNOWN|FONTS)\w* = [\s\S]*?;\n/g, "");
        for (const m of s.matchAll(new RegExp("\\bT\\(\\s*(" + STR + ")", "g"))) { add(JSON.parse(m[1])); }
        // any other literal that reads like a text
        for (const m of s.matchAll(new RegExp(STR, "g"))) {
            let t = "";
            try { t = JSON.parse(m[0]); } catch (e) { continue; }
            if (/^(%\d )?[A-Z][A-Za-z]/.test(t) && !KEYS.test(t) && !PLAIN.has(t) && !/\+$/.test(t)) { add(t); }
        }
    });
    // the messages and notes of the readers and writers
    files(join(ROOT, "js", "io")).concat(files(join(ROOT, "js", "core"))).forEach(function (f) {
        const s = readFileSync(f, "utf8");
        for (const m of s.matchAll(new RegExp("new Error\\((" + STR + ")", "g"))) { add(JSON.parse(m[1])); }
        for (const m of s.matchAll(/"[A-Z][a-z]+ [^"\n]*[a-z](?:\.|: )"/g)) { add(JSON.parse(m[0]).trim()); }
    });
    Object.values(EFFECTS).forEach(function (e) { add(e.name); Object.values(e.set).forEach(function (d) { add(d[0]); if (Array.isArray(d[4])) { d[4].forEach(function (o) { add(o[0].toUpperCase() + o.slice(1)); }); } }); });
    Object.keys(HARMONIES).forEach(add);
    // "Name..." uses the text of "Name"
    out.forEach(function (t) { if (/\.\.\.$/.test(t) && out.has(t.slice(0, -3))) { out.delete(t); } });
    ["lowercase", "W:", "H:"].forEach(function (t) { out.add(t); });
    return out;
}
