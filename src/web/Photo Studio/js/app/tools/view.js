/*
    Photo Studio - Hand, Rotate View and Zoom
*/

import { app, T, on, opt, setOpt } from "../state.js";
import { numField } from "../ui.js";
import { tool } from "../bars.js";
import { pan, zoomTo, zoomStep, zoom, fit, actual, printSize, setView, viewSize, redraw, stage } from "../stage.js";
import { item, run } from "../commands.js";
import { yes, button, kinds, label } from "./kit.js";
import { meet } from "../../core/raster.js";

const VIEW = [["Actual Pixels", actual], ["Fit Screen", function () { fit(); }], ["Fill Screen", function () { fit(true); }], ["Print Size", printSize]];
const buttons = function (b) { VIEW.forEach(function (v) { button(b, v[0], v[1], { off: function () { return !app.tab; } }); }); };
const views = function () { return [item("fit"), item("actual"), item("printSize"), { sep: 1 }, item("zoomIn"), item("zoomOut"), { sep: 1 }, item("resetTurn")]; };

/* ---------- hand ---------- */

let from = null, speed = null;
tool({
    id: "hand", name: "Hand Tool", icon: "hand", hint: "Drag to move the picture in the window. Hold the space bar to use it from any other tool.", guides: false,
    cursor: function () { return from ? "grabbing" : "grab"; },
    down: function (p) { from = p; speed = null; },
    move: function (p) { if (!from) { return; } pan(p.sx - from.sx, p.sy - from.sy); speed = { x: p.sx - from.sx, y: p.sy - from.sy }; from = p; },
    up: function () { from = null; },
    abort: function () { from = null; },
    twice: function () { if (app.tab) { fit(); } },
    menu: views,
    bar: buttons
});
void speed;

/* ---------- zoom ---------- */

const O = function () { return opt("zoom", { dir: "in", scrub: true }); };
function zoomer(id, dir) {
    let d = null, box = null;
    const out = function (p) { const n = dir || O().dir; return p && p.alt && !dir ? (n === "in" ? "out" : "in") : n; };
    return {
        id: id, name: "Zoom Tool", icon: "zoom", hint: "Click or drag to the right to zoom in, hold Alt or drag to the left to zoom out.", guides: false,
        cursor: function () { return "icon:" + (out({ alt: stage.keys.alt }) === "in" ? "zoomin" : "zoomout") + ",8,8"; },
        down: function (p) { d = { p: p, z: zoom(), far: false }; box = null; },
        move: function (p) {
            if (!d) { return; }
            const dx = p.sx - d.p.sx, dy = p.sy - d.p.sy;
            if (!d.far && Math.hypot(dx, dy) < 4) { return; }
            d.far = true;
            if (O().scrub) { zoomTo(d.z * Math.pow(1.01, dx), d.p.sx, d.p.sy); } else { box = { x: Math.min(d.p.x, p.x), y: Math.min(d.p.y, p.y), w: Math.abs(p.x - d.p.x), h: Math.abs(p.y - d.p.y) }; redraw("over"); }
        },
        up: function (p) {
            if (!d) { return; }
            const st = app.tab.hist.st, b = box && meet(box, { x: 0, y: 0, w: st.w, h: st.h });
            if (!d.far) { zoomStep(out(p) === "in" ? 1 : -1, p.sx, p.sy); } else if (b) { fit(false, b); }
            d = box = null;
        },
        abort: function () { d = box = null; },
        draw: function (c, s) { if (box) { const a = s(box.x, box.y), b = s(box.x + box.w, box.y + box.h); c.strokeStyle = "#000"; c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); c.strokeStyle = "#fff"; c.setLineDash([3, 3]); c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); } },
        twice: function () { if (app.tab) { actual(); } },
        menu: views,
        bar: function (b) { kinds(b, O, "dir", [["in", "zoomin", "Zoom In"], ["out", "zoomout", "Zoom Out"]]); b.sep(); yes(b, O, "scrub", "Scrubby Zoom", { title: "Drag to the left to zoom out and to the right to zoom in" }); b.sep(); buttons(b); }
    };
}
const z = tool(zoomer("zoom", ""));
z.plus = zoomer("zoomin", "in");
z.less = zoomer("zoomout", "out");

/* ---------- rotate view ---------- */

let r = null, shown = null;
const deg = function () { return app.tab ? Math.round(app.tab.view.turn * 1800 / Math.PI) / 10 : 0; };
const ang = function (p) { const s = viewSize(); return Math.atan2(p.sy - s[1] / 2, p.sx - s[0] / 2); };
const norm = function (a) { return Math.atan2(Math.sin(a), Math.cos(a)); };
tool({
    id: "rotate", name: "Rotate View Tool", icon: "rotate", cursor: "icon:rotate,10,10", hint: "Drag to turn the view. The picture itself does not change. Hold Shift for steps of 15 degrees.", guides: false,
    down: function (p) { r = { a: ang(p), t: app.tab.view.turn }; },
    move: function (p) { if (!r) { return; } let t = norm(r.t + ang(p) - r.a); if (p.shift) { t = Math.round(t / (Math.PI / 12)) * Math.PI / 12; } setView({ turn: Math.abs(t) < 0.004 ? 0 : t }); },
    up: function () { r = null; },
    abort: function () { r = null; },
    draw: function (c) { if (!r) { return; } const s = viewSize(), x = s[0] / 2, y = s[1] / 2, t = app.tab.view.turn; c.translate(x, y); c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.6)"; c.beginPath(); c.arc(0, 0, 46, 0, 7); c.stroke(); c.lineWidth = 1.4; c.strokeStyle = "#fff"; c.stroke(); c.rotate(t); c.fillStyle = "#d33"; c.beginPath(); c.moveTo(0, -42); c.lineTo(7, 0); c.lineTo(-7, 0); c.fill(); c.fillStyle = "#eee"; c.beginPath(); c.moveTo(0, 42); c.lineTo(7, 0); c.lineTo(-7, 0); c.fill(); },
    twice: function () { if (app.tab) { setView({ turn: 0 }); } },
    bar: function (b) { const n = numField({ value: deg(), min: -180, max: 180, digits: 1, unit: "\u00B0", width: 56, title: T("Rotation Angle"), put: function (v) { setView({ turn: v * Math.PI / 180 }); } }); b.add(label("Rotation Angle:"), n); shown = n; button(b, "Reset View", function () { run("resetTurn"); }); }
});

on("view tab", function () { if (shown && shown.isConnected && document.activeElement !== shown) { shown.set(deg()); } });
export { setOpt };
