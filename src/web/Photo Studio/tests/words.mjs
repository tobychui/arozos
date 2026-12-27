// Every English text of the interface, read from the source code. The texts are
// the keys of locale/photostudio.json, so the locale test can tell what is missing.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FILTERS } from "../js/core/filters.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STR = '"(?:[^"\\\\\\n]|\\\\.)*"';
const files = function (dir) { return readdirSync(dir).flatMap(function (n) { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.js$/.test(n) ? [p] : []; }); };
// names of formats and of the app, and marks for the code, stay as they are
const PLAIN = /^(?:AVIF|BMP|GIF|JPEG|PNG|TIFF|WebP|RGB|Photo Studio|not pixels|no-webgl|raster is read only|(?:program|shader|unknown \w+) |[a-z]+)$/;

// the texts inside the first argument of T(...), also behind a condition
function first(s, at, add) {
    for (let j = at, deep = 1; j < s.length && deep && j - at < 400; j++) {
        const c = s[j];
        if (c === '"') { const m = new RegExp(STR, "y"); m.lastIndex = j; const q = m.exec(s); if (!q) { return; } if (!/[=!]== ?$/.test(s.slice(Math.max(0, j - 5), j))) { add(JSON.parse(q[0])); } j += q[0].length - 1; } else if ("([{".includes(c)) { deep++; } else if (")]}".includes(c)) { deep--; } else if (c === "," && deep === 1) { return; }
    }
}

export function words() {
    const out = new Set(), add = function (s) { if (/[A-Za-z]{2}/.test(s) && !PLAIN.test(s)) { out.add(s); } };
    files(join(ROOT, "js")).forEach(function (f) {
        const s = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        for (const m of s.matchAll(/(?<![\w.])T\(/g)) { first(s, m.index + 2, add); }
        [["(?:new Error|stop|toast)\\(\\s*", ""], ["\\b(?:label|hint):\\s*", ""], ['\\bcmd\\(\\s*"[^"]*",\\s*', ""]].forEach(function (q) { for (const m of s.matchAll(new RegExp(q[0] + "(" + STR + ")", "g"))) { add(JSON.parse(m[1])); } });
    });
    Object.values(FILTERS).forEach(function (f) { add(f.name); });
    return out;
}
