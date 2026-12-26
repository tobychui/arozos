/*
    Vector Studio - menus under a real press: pointerdown first, then the
    click, which only reaches an item that is still in the page. The page is
    a small stand-in with just what the menus use.
*/

import { check, done } from "./check.mjs";

class Node {
    constructor(tag) { this.tag = tag; this.kids = []; this.parentNode = null; this.className = ""; this.style = {}; this.on = []; this.text = ""; }
    get lastChild() { return this.kids[this.kids.length - 1] || null; }
    get firstChild() { return this.kids[0] || null; }
    get textContent() { return this.text + this.kids.map(function (k) { return k.textContent; }).join(""); }
    get classList() {
        const e = this, all = function () { return e.className.split(/[ .]+/).filter(Boolean); };
        return { contains: function (c) { return all().includes(c); }, add: function (c) { e.className = all().concat(c).join(" "); }, remove: function (c) { e.className = all().filter(function (k) { return k !== c; }).join(" "); } };
    }
    appendChild(c) { c.remove(); c.parentNode = this; this.kids.push(c); return c; }
    remove() { const p = this.parentNode; if (p) { p.kids.splice(p.kids.indexOf(this), 1); this.parentNode = null; } }
    setAttribute() { }
    contains(n) { for (; n; n = n.parentNode) { if (n === this) { return true; } } return false; }
    matches(q) { return q.replace(":scope > ", "").split(".").filter(Boolean).every(function (c) { return this.classList.contains(c); }, this); }
    closest(q) { for (let n = this; n; n = n.parentNode) { if (n.matches(q)) { return n; } } return null; }
    querySelectorAll(q) { const out = []; this.kids.forEach(function (k) { if (k.matches(q)) { out.push(k); } if (q.indexOf(":scope") < 0) { out.push.apply(out, k.querySelectorAll(q)); } }); return out; }
    querySelector(q) { return this.querySelectorAll(q)[0] || null; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
    addEventListener(type, fn, capture) { this.on.push({ type: type, fn: fn, capture: !!capture }); }
}
const body = new Node("body"), page = new Node("document");
page.appendChild(body);
page.body = body;
page.createElement = function (t) { return new Node(t); };
page.createElementNS = function (ns, t) { return new Node(t); };
page.createTextNode = function (t) { const n = new Node("#text"); n.text = t; return n; };
globalThis.Node = Node;
globalThis.document = page;
globalThis.window = { addEventListener: function () { } };
globalThis.innerWidth = 1000;
globalThis.innerHeight = 800;

function fire(type, target) {
    const way = [], e = { type: type, target: target, preventDefault: function () { }, stopPropagation: function () { e.stopped = true; } };
    for (let n = target; n; n = n.parentNode) { way.push(n); }
    const at = function (n, capture) { if (!e.stopped) { n.on.filter(function (l) { return l.type === type && l.capture === capture; }).forEach(function (l) { l.fn(e); }); } };
    way.slice().reverse().forEach(function (n) { at(n, true); });
    way.forEach(function (n) { at(n, false); });
}
// what a mouse does: an item removed by the press never gets the click
function press(target) { fire("pointerdown", target); fire("click", page.contains(target) ? target : body); }

const { showMenu, menuOpen } = await import("../js/app/ui.js");
let ran = "";
const items = function () { return [{ label: "One", run: function () { ran += "1"; } }, { label: "Off", off: true, run: function () { ran += "x"; } }, { label: "More", items: [{ label: "Two", run: function () { ran += "2"; } }] }]; };

let m = showMenu(items(), 10, 10);
press(m.kids[0].querySelector(".menu-label"));
check("a press on an item runs it", ran === "1", ran);
check("and closes the menu", !menuOpen());

m = showMenu(items(), 10, 10);
fire("mouseenter", m.kids[2]);
press(m.kids[2].querySelector(".menu").kids[0]);
check("so does an item of a submenu", ran === "12", ran);

m = showMenu(items(), 10, 10);
press(m.kids[1]);
check("a grey item does nothing", ran === "12" && menuOpen(), ran);
press(body);
check("a press beside the menu closes it", !menuOpen() && ran === "12");
done("menus");
