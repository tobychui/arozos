/*
    Vector Studio - type: runs of styles, line breaking, caret and clicks.
    Every character is as wide as half its size here, so results are exact.
*/

import { check, near, done } from "./check.mjs";
import { newDoc, make, insert } from "../js/core/model.js";
import { ellipse } from "../js/core/shapes.js";
import { subLength, polySub } from "../js/core/geom.js";
import * as X from "../js/core/text.js";

X.setMeasure(function (text, st) { return { w: Array.from(text).length * st.size / 2, asc: st.size * 0.8, desc: st.size * 0.2 }; });
const doc = newDoc({ width: 500, height: 500 });
function text(t, o) {
    const n = make(doc, "text", Object.assign({ kind: "point", m: [1, 0, 0, 1, 0, 0], runs: [{ t: t }], style: Object.assign({}, X.STYLE, { size: 20 }), align: "left", fill: { t: "solid", c: "#000000" } }, o));
    insert(doc.root.children[0], n);
    return n;
}
const lines = function (n) { delete n._lay; return X.layoutText(n).lines.map(function (l) { return l.parts.map(function (p) { return p.text; }).join(""); }); };
const runs = function (n) { return n.runs.map(function (r) { return r.t + (r.s ? JSON.stringify(r.s) : ""); }).join("|"); };

// styles of a part of the text
let n = text("Hello world");
X.styleRange(n, 0, 5, { weight: 700 });
check("a part gets its own run", runs(n) === 'Hello{"weight":700}| world', runs(n));
X.styleRange(n, 3, 8, { italic: 1 });
check("runs are cut where styles meet", n.runs.length === 4 && X.textOf(n) === "Hello world", runs(n));
X.styleRange(n, 0, 11, { weight: 400, italic: 0 });
check("the same style joins runs again", n.runs.length === 1, runs(n));
X.styleRange(n, 6, 11, { size: 40 });
check("style at an index", X.styleAt(n, 2).size === 20 && X.styleAt(n, 7).size === 40);
X.styleRange(n, 0, 11, { size: 30 });
check("a style for all text goes to the object", n.style.size === 30 && n.runs.length === 1, runs(n));

// typing
n = text("Hello world");
X.styleRange(n, 0, 5, { weight: 700 });
X.replaceText(n, 5, 5, "!");
check("typing follows the style before it", runs(n) === 'Hello!{"weight":700}| world', runs(n));
X.replaceText(n, 0, 6, "");
check("deleted runs disappear", runs(n) === " world", runs(n));
X.replaceText(n, 0, 99, "");
check("empty text keeps one run", n.runs.length === 1 && X.textOf(n) === "", runs(n));
X.replaceText(n, 0, 0, "again");
check("text can be typed into it", X.textOf(n) === "again");

// lines
check("point type breaks at returns only", lines(text("a b\nc")).join("/") === "a b/c");
const area = function (t, w) { return text(t, { kind: "area", w: w, h: 200 }); };
check("area type wraps between words", lines(area("one two three", 75)).map(function (s) { return s.trim(); }).join("/") === "one two/three", lines(area("one two three", 75)).join("/"));
check("a word longer than the line is cut", lines(area("abcdefghij", 45)).every(function (l) { return l.length <= 4; }), lines(area("abcdefghij", 45)).join("/"));
check("nothing is lost by wrapping", lines(area("one two three four five six", 45)).join("").replace(/\s/g, "") === "onetwothreefourfivesix");
const cjk = lines(area("\u4E2D\u6587\u6587\u5B57\u3002\u7B2C\u4E8C\u53E5", 40));
check("Chinese breaks between characters", cjk.length >= 2, cjk.join("/"));
check("no line starts with a full stop", cjk.every(function (l) { return l[0] !== "\u3002"; }), cjk.join("/"));
check("a tiny frame does not hang", lines(area("some words", 0.5)).length >= 1);

// alignment: the middle of a centred line is the anchor
["left", "center", "right"].forEach(function (a, i) {
    const c = X.layoutText(text("abcd", { align: a })).lines[0];
    near(a + " aligned line", c.x, [0, -20, -40][i], 1e-6);
});
n = area("aa bb cc dd ee", 75);
n.align = "justify";
const wide = X.layoutText(n).lines;
check("justified lines fill the width except the last", wide.length > 1 && Math.abs(wide[0].parts.reduce(function (m, p) { return Math.max(m, p.x + X.widthOf(p.text.replace(/\s+$/, ""), p.st)); }, 0) - 75) < 11, wide.length);

// caret and clicks agree
n = text("caret\ntest");
for (let i = 0; i <= 10; i++) {
    const c = X.caretAt(n, i);
    check("click on caret " + i, X.indexAt(n, c.x + 0.1, c.y - 2) === i, X.indexAt(n, c.x + 0.1, c.y - 2));
}
check("selection boxes, one a line", X.rangeBoxes(n, 2, 8).length === 2);
near("selected width", X.rangeBoxes(n, 6, 8)[0].w, 20, 1e-6);

// letters outside of the basic plane are one character
n = text("a\u{20000}b");
check("a click never splits a character pair", [0, 1, 3, 4].indexOf(X.indexAt(n, 14, 0)) >= 0, X.indexAt(n, 14, 0));

// along a path
const ring = ellipse(100, 100, 50, 50);
n = text("around", { kind: "path", path: ring, off: 0 });
const g = X.layoutText(n).glyphs;
check("one glyph a letter", g.length === 6);
check("letters sit on the path", g.every(function (q) { return Math.abs(Math.hypot(q.x - 100, q.y - 100) - 50) < 2; }));
n = text("x".repeat(200), { kind: "path", path: ring, off: 0 });
const shown = function (q) { return X.layoutText(q).glyphs.filter(function (c) { return c.shown; }).length; };
check("text goes around a closed path once", shown(n) === Math.round(subLength(ring[0]) / 10), shown(n));
check("the rest is marked as overflow", X.layoutText(n).over === true);
n = text("abcdefghij", { kind: "path", path: [polySub([{ x: 0, y: 0 }, { x: 52, y: 0 }], false)], off: 0 });
check("an open path ends the text", shown(n) === 5, shown(n));

near("height needed for two lines", X.neededHeight(area("one two three", 75)), 20 * 1.2 + X.neededHeight(area("one", 75)), 0.5);
check("font names are quoted", X.fontStack('My "Font"').indexOf('"Font"') < 0, X.fontStack('My "Font"'));
done("type");
