/*
    Photo Studio - the History, Navigator, Info and Histogram panels
*/

import { app, T, now, shown, commit, toState, emit, keepPrefs, pref } from "../state.js";
import { el, clear, icon, iconBtn, form, slider, numField, select, check, hold, lenText, UNITS, showMenu } from "../ui.js";
import { panel } from "../dock.js";
import { run } from "../commands.js";
import { stage, setView, zoomTo, viewBox } from "../stage.js";
import { pixelAt } from "../ops.js";
import { bytes } from "../bars.js";
import { marks } from "../tools/measure.js";
import { toCmyk, toHsb, toLab, toHex, lum } from "../../core/color.js";
import { put } from "../../core/model.js";
import { reduced, histOf } from "../preview.js";
import { bars, stats } from "../adjustui.js";
import { canvasOf } from "../thumbs.js";
import { sure, newFrom } from "../files.js";

/* ---------- History ---------- */

export function snapshot(ask) {
    const h = app.tab.hist, n = T("Snapshot %1", h.snaps.length), go = function (name) { h.snaps.push({ label: name || n, st: h.st }); emit("doc", { history: true }); };
    if (ask) { form(T("New Snapshot"), [{ key: "n", label: T("Name:"), type: "text", value: n }], function (v) { go(v.n); }); } else { go(); }
}
panel({
    id: "history", name: "History", icon: "history", on: "doc tab", grow: true, calm: true,
    menu: function () {
        const no = !app.tab;
        return [{ label: T("Step Forward"), off: no, run: function () { run("forward"); } }, { label: T("Step Backward"), off: no, run: function () { run("backward"); } }, { sep: 1 }, { label: T("New Snapshot..."), off: no, run: function () { snapshot(true); } }, { label: T("Clear History"), off: no, run: clearHistory }, { label: T("New Document"), off: no, run: function () { newFrom(now()); } }, { sep: 1 }, { label: T("History Options..."), run: function () { run("prefs", "Performance"); } }];
    },
    build: function (body) {
        const snaps = el("div.hist-snaps"), list = el("div.hist-list");
        let tab = null, items = [], drawn = "";
        const foot = el("div.prop-foot", iconBtn("newdoc", T("Create new document from current state"), function () { if (app.tab) { newFrom(now()); } }), iconBtn("camera", T("Create new snapshot"), function (e) { if (app.tab) { snapshot(e.altKey); } }), iconBtn("trash", T("Delete current state"), async function (e) { const t = app.tab; if (!t || !t.hist.at) { return; } const l = t.hist.items[t.hist.at].label; if (e.altKey || await sure(T("Delete State"), T("Delete state \"%1\" and those following it?", T(l)), T("Yes"))) { const i = t.hist.at; toState(i - 1); t.hist.items.length = i; emit("doc", { history: true }); } }));
        body.append(snaps, list, foot);
        const row = function (it, pic, go, on1) {
            const mark = el("button.hist-mark", { type: "button", title: T("Sets the source for the history brush"), onclick: function (e) { e.stopPropagation(); app.tab.hist.brush = it; emit("doc", { history: true }); } }, app.tab.hist.brush === it ? icon("histbrush") : null), r = el("div.hist-row" + (on1 ? ".on" : ""), mark, pic, el("span", T(it.label)));
            r.addEventListener("pointerdown", function (e) { if (e.button === 0 && !e.target.closest(".hist-mark")) { go(); } });
            return r;
        };
        return function () {
            if (!app.tab) { clear(snaps); clear(list); tab = null; drawn = ""; return; }
            const h = app.tab.hist, key = h.items.length + "," + h.at + "," + h.snaps.length + "," + h.items.indexOf(h.brush) + "," + h.snaps.indexOf(h.brush);
            if (tab === app.tab && drawn === key && items.length === h.items.length && items[items.length - 1] === h.items[h.items.length - 1].label) { return; }
            tab = app.tab; drawn = key; items = h.items.map(function (i) { return i.label; });
            clear(snaps); clear(list);
            h.snaps.forEach(function (s, i) {
                if (!s.pic || s.of !== s.st) { s.of = s.st; try { const p = reduced(s.st, 64); s.pic = canvasOf(new ImageData(new Uint8ClampedArray(p.d.buffer), p.w, p.h), p.w, p.h, "hist-pic"); } catch (e) { s.pic = el("span.hist-pic"); } }
                const r = row(s, s.pic, function () { if (h.st !== s.st) { commit(s.label, s.st); } }, false);
                r.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu([{ label: T("Rename..."), run: function () { form(T("Rename Snapshot"), [{ key: "n", label: T("Name:"), type: "text", value: T(s.label) }], function (v) { s.label = v.n || s.label; drawn = ""; emit("doc", { history: true }); }); } }, { label: T("Delete"), off: h.snaps.length < 2, run: function () { h.snaps.splice(i, 1); if (h.brush === s) { h.brush = h.snaps[0]; } emit("doc", { history: true }); } }, { label: T("New Document"), run: function () { newFrom(s.st); } }], e.clientX, e.clientY); });
                snaps.appendChild(r);
            });
            h.items.forEach(function (it, i) { const r = row(it, el("span.hist-dot"), function () { if (app.tab.hist.at !== i) { toState(i); } }, i === h.at); if (i > h.at) { r.classList.add("later"); } list.appendChild(r); });
            const cur = list.children[h.at];
            if (cur) { cur.scrollIntoView({ block: "nearest" }); }
        };
    }
});
export function clearHistory() { const t = app.tab; if (!t) { return; } const h = t.hist, it = h.items[h.at]; h.items = [it]; h.at = 0; if (!h.snaps.includes(h.brush)) { h.brush = it; } emit("doc", { history: true }); }

/* ---------- Navigator ---------- */

panel({
    id: "navigator", name: "Navigator", icon: "navigator", on: "doc tab view", grow: true, calm: true,
    build: function (body) {
        const cv = el("canvas"), frame = el("i"), pic = el("div.navi-pic", cv, frame), z = numField({ value: 100, min: 0.33, max: 3200, digits: 2, unit: "%", width: 58, title: T("Zoom"), put: function (v) { zoomTo(v / 100); } }), s = slider({ min: -8, max: 5, digits: 2, value: 0, title: T("Zoom"), put: function (v) { zoomTo(Math.pow(2, v)); } });
        let was = null, k = 1;
        body.append(el("div.navi-box", pic), el("div.navi-foot", z, el("button.plain", { type: "button", title: T("Zoom Out"), onclick: function () { run("zoomOut"); } }, icon("zoomout")), s, el("button.plain", { type: "button", title: T("Zoom In"), onclick: function () { run("zoomIn"); } }, icon("zoomin"))));
        pic.addEventListener("pointerdown", function (e) { if (e.button || !app.tab) { return; } e.preventDefault(); const go = function (ev) { const r = cv.getBoundingClientRect(); setView({ x: (ev.clientX - r.left) / r.width * now().w, y: (ev.clientY - r.top) / r.height * now().h }); }; go(e); hold(go); });
        return function () {
            pic.classList.toggle("none", !app.tab);
            if (!app.tab) { was = null; return; }
            const st = shown(), v = app.tab.view, W = Math.max(60, body.clientWidth - 20), H = Math.max(50, body.clientHeight - 50);
            k = Math.min(W / st.w, H / st.h);
            if (was !== st && stage.R && !stage.R.lost) { was = st; try { const p = reduced(st, 512); cv.width = p.w; cv.height = p.h; cv.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(p.d.buffer), p.w, p.h), 0, 0); } catch (e) { was = null; } }
            cv.style.width = st.w * k + "px"; cv.style.height = st.h * k + "px";
            const b = viewBox(), x0 = Math.max(0, b.x), y0 = Math.max(0, b.y), x1 = Math.min(st.w, b.x + b.w), y1 = Math.min(st.h, b.y + b.h);
            frame.style.cssText = "left:" + x0 * k + "px;top:" + y0 * k + "px;width:" + Math.max(3, (x1 - x0) * k) + "px;height:" + Math.max(3, (y1 - y0) * k) + "px";
            z.set(v.z * 100); s.set(Math.log2(v.z));
        };
    }
});

/* ---------- Info ---------- */

const READ = { rgb: "RGB Color", hex: "Web Color", hsb: "HSB Color", cmyk: "CMYK Color", lab: "Lab Color", gray: "Grayscale", op: "Opacity" };
function reading(kind, c) {
    const n = function (v) { return c ? String(Math.round(v)) : ""; }, p = function (v) { return c ? Math.round(v) + "%" : ""; };
    const q = c || [0, 0, 0, 0];
    if (kind === "hsb") { const h = toHsb(q); return [["H:", c ? Math.round(h[0]) + "\u00b0" : ""], ["S:", p(h[1])], ["B:", p(h[2])]]; }
    if (kind === "cmyk") { const h = toCmyk(q); return [["C:", p(h[0])], ["M:", p(h[1])], ["Y:", p(h[2])], ["K:", p(h[3])]]; }
    if (kind === "lab") { const h = toLab(q); return [["L:", n(h[0])], ["a:", n(h[1])], ["b:", n(h[2])]]; }
    if (kind === "gray") { return [["K:", p(100 - lum(q[0], q[1], q[2]) / 2.55)]]; }
    if (kind === "op") { return [["Op:", p(q[3] / 2.55)]]; }
    if (kind === "hex") { const h = toHex(q).replace("#", "").toUpperCase(); return [["R:", c ? h.slice(0, 2) : ""], ["G:", c ? h.slice(2, 4) : ""], ["B:", c ? h.slice(4, 6) : ""]]; }
    return [["R:", n(q[0])], ["G:", n(q[1])], ["B:", n(q[2])]];
}
const infoSet = function () { const p = app.prefs.infoPanel && app.prefs.infoPanel.a ? app.prefs.infoPanel : app.prefs.infoPanel = { a: "rgb", b: "cmyk", s: "rgb" }; return p; };
panel({
    id: "info", name: "Info", icon: "info", key: "F8", on: "doc tab pointer tool prefs", calm: true,
    menu: function () { return [{ label: T("Panel Options..."), run: function () { const o = Object.keys(READ).map(function (k) { return [k, T(READ[k])]; }), i = infoSet(); form(T("Info Panel Options"), [{ key: "a", label: T("First Color Readout:"), type: "pick", options: o, value: i.a }, { key: "b", label: T("Second Color Readout:"), type: "pick", options: o, value: i.b }, { key: "u", label: T("Ruler Units:"), type: "pick", options: Object.keys(UNITS).map(function (k) { return [k, T(UNITS[k])]; }), value: app.prefs.units }], function (v) { app.prefs.infoPanel = { a: v.a, b: v.b, s: v.a }; pref("units", v.u); keepPrefs(); }); } }]; },
    build: function (body) {
        const cell = function () { const v = el("div.info-vals"); return v; }, a = cell(), b = cell(), xy = cell(), wh = cell(), more = el("div.info-more"), foot = el("div.info-foot");
        body.append(el("div.info-grid", el("div", icon("eyedropper"), a), el("div", icon("eyedropper"), b), el("div", icon("addpoint"), xy), el("div", icon("marquee"), wh)), more, foot);
        const fill = function (box, l) { while (box.children.length < l.length) { box.appendChild(el("div", el("b"), el("span"))); } while (box.children.length > l.length) { box.lastChild.remove(); } l.forEach(function (q, i) { const r = box.children[i]; if (r.firstChild.textContent !== q[0]) { r.firstChild.textContent = q[0]; } if (r.lastChild.textContent !== q[1]) { r.lastChild.textContent = q[1]; } }); };
        const pickMenu = function (box, k) { box.parentNode.firstChild.addEventListener("click", function (e) { showMenu(Object.keys(READ).map(function (q) { return { label: T(READ[q]), on: infoSet()[k] === q, run: function () { infoSet()[k] = q; keepPrefs(); emit("pointer"); } }; }), e.clientX, e.clientY); }); };
        pickMenu(a, "a"); pickMenu(b, "b");
        return function () {
            const i = infoSet(), st = app.tab ? shown() : null, m = stage.mouse, inside = st && m && m.inside && m.x >= 0 && m.y >= 0 && m.x < st.w && m.y < st.h;
            let c = null;
            if (inside && !stage.sizing) { try { c = pixelAt(st, m.x, m.y, true, 1); } catch (e) { c = null; } if (c && !c[3]) { c = null; } }
            fill(a, reading(i.a, c)); fill(b, reading(i.b, c));
            fill(xy, [["X:", st && m && m.inside ? lenText(m.x) : ""], ["Y:", st && m && m.inside ? lenText(m.y) : ""]]);
            let s = null;
            if (app.ruler) { const q = app.ruler; s = [["A:", app.rulerAngle === undefined ? "" : Math.round(Math.abs(app.rulerAngle) * 10) / 10 + "\u00b0"], ["L:", lenText(Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]))]]; } else { const r = st && st.sel ? st.sel.bounds() : null, g = stage.sizing && app.dragBox ? app.dragBox : r; s = [["W:", g ? lenText(g.w) : ""], ["H:", g ? lenText(g.h) : ""]]; }
            fill(wh, s);
            const l = st ? marks(st).samplers : [], key = l.length + i.s;
            if (more.dataset.key !== key) { clear(more); more.dataset.key = key; l.forEach(function (q, j) { more.appendChild(el("div", el("em", "#" + (j + 1)), el("div.info-vals"))); }); }
            l.forEach(function (q, j) { let z = null; try { z = pixelAt(st, q[0], q[1], true, 1); } catch (e) { z = null; } fill(more.children[j].lastChild, reading(i.s, z && z[3] ? z : null)); });
            const t = (st ? T("Doc: %1", bytes(st.w * st.h * 3 * (st.max > 255 ? 2 : 1))) + "\n\n" : "") + (app.tool && app.tool.hint ? T(app.tool.hint) : "");
            if (foot.textContent !== t) { foot.textContent = t; }
        };
    }
});

/* ---------- Histogram ---------- */

panel({
    id: "histogram", name: "Histogram", icon: "histogram", on: "doc tab", calm: true,
    menu: function () { const big = app.prefs.histBig !== false; return [{ label: T("Compact View"), on: !big, run: function () { app.prefs.histBig = false; emit("doc", { soft: true }); } }, { label: T("Expanded View"), on: big, run: function () { app.prefs.histBig = true; emit("doc", { soft: true }); } }]; },
    build: function (body) {
        let kind = "colors", h = null;
        const cv = el("canvas", { width: 256, height: 110 }), ch = select([["lum", T("Luminosity")], ["rgb", "RGB"], ["r", T("Red")], ["g", T("Green")], ["b", T("Blue")], ["colors", T("Colors")]], kind, function (v) { kind = v; draw(); }, T("Channel")), src = check(T("Adjustment layers left out"), false, function () { fresh(); }), info = el("div.hist-stats"), top = el("div.arow", el("span", T("Channel:")), ch);
        body.append(top, cv, el("div.lv-ramp"), src, info);
        const list = function () { return kind === "colors" ? [[0, "#e00"], [1, "#0c0"], [2, "#22f"]] : [[{ lum: 3, rgb: 3, r: 0, g: 1, b: 2 }[kind], { r: "#c33", g: "#3a3", b: "#46d" }[kind] || "#111"]]; };
        const sums = function () { return kind === "rgb" || kind === "colors" ? h[0].map(function (v, i) { return v + h[1][i] + h[2][i]; }) : h[list()[0][0]]; };
        const draw = function () {
            if (!h) { return; }
            if (kind === "rgb") { const s = Uint32Array.from(h[0], function (v, i) { return v + h[1][i] + h[2][i]; }); bars(cv, [s], 0, "#111"); } else { bars(cv, h, list(), null, kind === "colors" ? "#2b2b2b" : "#8a8a8a"); }
            const q = sums(), s = stats(q);
            let n = 0, med = 0;
            while (med < 255 && (n += q[med]) < s.n / 2) { med++; }
            put2([[T("Mean:"), s.mean.toFixed(2)], [T("Std Dev:"), s.dev.toFixed(2)], [T("Median:"), String(med)], [T("Pixels:"), String(s.n)], [T("Level:"), ""], [T("Count:"), ""], [T("Percentile:"), ""]]);
        };
        const put2 = function (l) { clear(info); l.forEach(function (q) { info.appendChild(el("div", el("b", q[0]), el("span", q[1]))); }); };
        cv.addEventListener("pointermove", function (e) { if (!h) { return; } const r = cv.getBoundingClientRect(), i = Math.max(0, Math.min(255, Math.floor((e.clientX - r.left) / r.width * 256))), q = sums(); let a = 0, t = 0; for (let k = 0; k < 256; k++) { t += q[k]; if (k <= i) { a += q[k]; } } const c = info.children; if (c.length > 6) { c[4].lastChild.textContent = i; c[5].lastChild.textContent = q[i]; c[6].lastChild.textContent = (t ? a / t * 100 : 0).toFixed(2); } });
        cv.addEventListener("pointerleave", draw);
        const fresh = function () {
            const big = app.prefs.histBig !== false;
            [top, src, info].forEach(function (n) { n.classList.toggle("none", !big); });
            if (!app.tab) { h = [0, 1, 2, 3].map(function () { return new Uint32Array(256); }); draw(); return; }
            const st = now(), hide = function (l) { return l.map(function (q) { return q.kind === "adjust" ? Object.assign({}, q, { on: false }) : q.kids ? Object.assign({}, q, { kids: hide(q.kids) }) : q; }); };
            h = src.box.checked ? histOf(put(st, { layers: hide(st.layers) }), null, "plain") : histOf(st);
            draw();
        };
        return fresh;
    }
});
