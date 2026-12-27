/*
    Photo Studio - Liquify

    The picture is shown reduced. Brushes change a field of shifts (one entry
    every 4 pixels of the view): for every place, how far away its colour comes
    from. OK bends the full picture by the same field.
*/

import { app, T, now, commit } from "../state.js";
import { el, dialog, slideRow, iconBtn, hold, busy } from "../ui.js";
import { resizeRect } from "../../core/transform.js";
import { meet } from "../../core/raster.js";
import { run as task, stopGroup } from "../jobs.js";
import { fail } from "../commands.js";
import * as O from "../ops.js";

const STEP = 4, TOOLS = [["push", "smudge", "Forward Warp Tool", "W"], ["back", "histbrush", "Reconstruct Tool", "R"], ["twirl", "rotate", "Twirl Clockwise Tool", "C"], ["pucker", "pucker", "Pucker Tool", "S"], ["bloat", "bloat", "Bloat Tool", "B"], ["left", "pushleft", "Push Left Tool", "O"], ["freeze", "quickmask", "Freeze Mask Tool", "F"], ["thaw", "eraser", "Thaw Mask Tool", "D"], ["hand", "hand", "Hand Tool", "H"], ["zoom", "zoom", "Zoom Tool", "Z"]];
const saved = { size: 100, density: 50, pressure: 100, rate: 80 };
export function liquifyDialog() {
    const st = now(), t = O.target(st, { again: liquifyDialog }), r = O.region(st, t, true), full = O.readRGBA(t, r), k = Math.min(1, 1400 / Math.max(r.w, r.h)), w = Math.max(1, Math.round(r.w * k)), h = Math.max(1, Math.round(r.h * k)), max = t.max;
    const small = k < 1 ? resizeRect(full, r.w, r.h, w, h, 4, max, "bilinear") : full, src = max > 255 ? Uint8ClampedArray.from(small, function (v) { return v / 257; }) : small;
    const G = Math.ceil(w / STEP) + 2, H = Math.ceil(h / STEP) + 2, g = new Float32Array(G * H * 2), ice = new Float32Array(G * H), sel = st.sel && t.kind !== "quick" ? st.sel : null;
    // what is not selected is frozen from the start
    if (sel) { for (let y = 0; y < H; y++) { const row = sel.readRect(r.x + t.x, Math.min(r.y + r.h - 1, Math.round(r.y + y * STEP / k)) + t.y, r.w, 1); for (let x = 0; x < G; x++) { ice[y * G + x] = 1 - row[Math.min(r.w - 1, Math.round(x * STEP / k))] / 255; } } }
    const cv = el("canvas", { width: w, height: h }), ring = el("div.lq-ring"), view = el("div.lq-view", el("div.lq-page", cv, ring)), page = view.firstChild, ctx = cv.getContext("2d");
    let tool = "push", z = 1, veil = true, moved = false;
    const o = saved, undo = [];
    const draw = function (b) {
        b = meet(b || { x: 0, y: 0, w: w, h: h }, { x: 0, y: 0, w: w, h: h });
        if (!b) { return; }
        const im = ctx.createImageData(b.w, b.h), d = im.data;
        for (let y = 0, i = 0; y < b.h; y++) {
            const Y = y + b.y, gy = Y / STEP, iy = gy | 0, fy = gy - iy;
            for (let x = 0; x < b.w; x++, i += 4) {
                const X = x + b.x, gx = X / STEP, ix = gx | 0, fx = gx - ix, p = iy * G + ix, a = (1 - fx) * (1 - fy), c = fx * (1 - fy), e = (1 - fx) * fy, f = fx * fy, q = p * 2, s = (p + G) * 2;
                const sx = Math.max(0, Math.min(w - 1.001, X + g[q] * a + g[q + 2] * c + g[s] * e + g[s + 2] * f)), sy = Math.max(0, Math.min(h - 1.001, Y + g[q + 1] * a + g[q + 3] * c + g[s + 1] * e + g[s + 3] * f)), jx = sx | 0, jy = sy | 0, ux = sx - jx, uy = sy - jy, m = (jy * w + jx) * 4, n = m + (jx < w - 1 ? 4 : 0), m2 = m + (jy < h - 1 ? w * 4 : 0), n2 = m2 + n - m;
                const A = src[m + 3], B = src[n + 3], C = src[m2 + 3], D = src[n2 + 3], k0 = (1 - ux) * (1 - uy) * A, k1 = ux * (1 - uy) * B, k2 = (1 - ux) * uy * C, k3 = ux * uy * D, sum = k0 + k1 + k2 + k3, red = veil ? (ice[p] * a + ice[p + 1] * c + ice[p + G] * e + ice[p + G + 1] * f) * 0.5 : 0;
                if (sum > 0) { for (let j = 0; j < 3; j++) { d[i + j] = (src[m + j] * k0 + src[n + j] * k1 + src[m2 + j] * k2 + src[n2 + j] * k3) / sum; } }
                d[i + 3] = sum;
                if (red > 0.004) { const al = d[i + 3] / 255, na = al + red * (1 - al); d[i] = (d[i] * al * (1 - red) + 255 * red) / na; d[i + 1] = d[i + 1] * al * (1 - red) / na; d[i + 2] = d[i + 2] * al * (1 - red) / na; d[i + 3] = na * 255; }
            }
        }
        ctx.putImageData(im, b.x, b.y);
    };
    const field = function (d, x, y, out) { x = Math.max(0, Math.min(G - 1.001, x)); y = Math.max(0, Math.min(H - 1.001, y)); const ix = x | 0, iy = y | 0, fx = x - ix, fy = y - iy, p = (iy * G + ix) * 2, q = p + G * 2; for (let c = 0; c < 2; c++) { out[c] = (d[p + c] * (1 - fx) + d[p + 2 + c] * fx) * (1 - fy) + (d[q + c] * (1 - fx) + d[q + 2 + c] * fx) * fy; } };
    // one touch of a brush at x, y in view pixels; dx, dy is the way since the last one
    const touch = function (x, y, dx, dy, alt, press) {
        const R = Math.max(2, o.size * k / 2), x0 = Math.max(0, Math.floor((x - R) / STEP)), y0 = Math.max(0, Math.floor((y - R) / STEP)), x1 = Math.min(G - 1, Math.ceil((x + R) / STEP)), y1 = Math.min(H - 1, Math.ceil((y + R) / STEP)), was = g.slice(), f = [0, 0], soft = 0.4 + (1 - o.density / 100) * 3, P = o.pressure / 100 * (press || 1), rate = o.rate / 100 * P;
        for (let j = y0; j <= y1; j++) {
            for (let i = x0; i <= x1; i++) {
                const X = i * STEP - x, Y = j * STEP - y, q = Math.hypot(X, Y) / R;
                if (q >= 1) { continue; }
                const n = j * G + i, m = Math.pow(1 - q * q, soft), a = m * (tool === "freeze" || tool === "thaw" ? 1 : 1 - ice[n]);
                let sx = X, sy = Y;
                if (tool === "freeze") { ice[n] = Math.min(1, ice[n] + m * P); continue; }
                if (tool === "thaw") { ice[n] = Math.max(0, ice[n] - m * P); continue; }
                if (tool === "back") { g[n * 2] *= 1 - a * 0.35 * rate; g[n * 2 + 1] *= 1 - a * 0.35 * rate; continue; }
                if (tool === "push") { sx -= dx * a * P; sy -= dy * a * P; } else if (tool === "left") { const v = alt ? -1 : 1; sx -= dy * a * P * v; sy += dx * a * P * v; }
                else if (tool === "twirl") { const u = (alt ? 1 : -1) * a * 0.09 * rate, c = Math.cos(u), s = Math.sin(u); sx = X * c - Y * s; sy = X * s + Y * c; }
                else { const v = 1 + (tool === "pucker" !== !!alt ? 1 : -1) * a * 0.06 * rate; sx = X * v; sy = Y * v; }
                field(was, (x + sx) / STEP, (y + sy) / STEP, f);
                g[n * 2] = f[0] + sx - X; g[n * 2 + 1] = f[1] + sy - Y;
            }
        }
        moved = true;
        draw({ x: Math.floor(x - R - 5), y: Math.floor(y - R - 5), w: Math.ceil(R * 2 + 10), h: Math.ceil(R * 2 + 10) });
    };
    const size = function () { page.style.width = w * z + "px"; page.style.height = h * z + "px"; }, fit = function () { z = Math.min(1 / Math.min(1, k) , (view.clientWidth - 20) / w, (view.clientHeight - 20) / h); size(); };
    const at = function (e) { const b = cv.getBoundingClientRect(); return [(e.clientX - b.left) / b.width * w, (e.clientY - b.top) / b.height * h]; };
    const follow = function (e) { const b = page.getBoundingClientRect(), n = o.size * k * z; ring.style.display = tool === "hand" || tool === "zoom" ? "none" : ""; ring.style.width = ring.style.height = n + "px"; ring.style.left = e.clientX - b.left - n / 2 + "px"; ring.style.top = e.clientY - b.top - n / 2 + "px"; view.style.cursor = tool === "hand" ? "grab" : tool === "zoom" ? "zoom-in" : "none"; };
    const zoom = function (f, e) { const b = view.getBoundingClientRect(), ax = e ? e.clientX - b.left : b.width / 2, ay = e ? e.clientY - b.top : b.height / 2, u = (view.scrollLeft + ax) / z, v = (view.scrollTop + ay) / z; z = Math.max(0.05, Math.min(16, z * f)); size(); view.scrollLeft = u * z - ax; view.scrollTop = v * z - ay; };
    view.addEventListener("pointermove", follow);
    view.addEventListener("wheel", function (e) { e.preventDefault(); zoom(e.deltaY < 0 ? 1.2 : 1 / 1.2, e); follow(e); }, { passive: false });
    view.addEventListener("pointerdown", function (e) {
        if (e.button) { return; }
        if (tool === "zoom") { zoom(e.altKey ? 0.5 : 2, e); return; }
        if (tool === "hand") { const x = e.clientX, y = e.clientY, a = view.scrollLeft, b = view.scrollTop; hold(function (ev) { view.scrollLeft = a - ev.clientX + x; view.scrollTop = b - ev.clientY + y; }); return; }
        undo.push([g.slice(), ice.slice()]); if (undo.length > 20) { undo.shift(); }
        let p = at(e), timer = 0, alt = e.altKey, press = 1;
        const still = /twirl|pucker|bloat|back|freeze|thaw/.test(tool), step = function () { touch(p[0], p[1], 0, 0, alt, press); };
        if (still) { step(); if (!/freeze|thaw/.test(tool)) { timer = setInterval(step, 40); } }
        hold(function (ev) {
            const q = at(ev), R = Math.max(1, o.size * k / 2), n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / Math.max(1, R * 0.2)));
            press = ev.pointerType === "pen" && ev.pressure ? ev.pressure : 1; alt = ev.altKey;
            for (let i = 1; i <= n; i++) { const x = p[0] + (q[0] - p[0]) * i / n, y = p[1] + (q[1] - p[1]) * i / n; if (!still || /freeze|thaw/.test(tool)) { touch(x, y, (q[0] - p[0]) / n, (q[1] - p[1]) / n, alt, press); } }
            p = q; follow(ev);
        }, function () { clearInterval(timer); });
    });
    const back = function () { const u = undo.pop(); if (u) { g.set(u[0]); ice.set(u[1]); draw(); } }, keep = function () { undo.push([g.slice(), ice.slice()]); };
    const pickTool = function (id) { tool = id; buttons.forEach(function (b, i) { b.classList.toggle("on", TOOLS[i][0] === id); }); view.style.cursor = ""; }, buttons = TOOLS.map(function (q) { return iconBtn(q[1], T(q[2]) + " (" + q[3] + ")", function () { pickTool(q[0]); }); });
    const line = function (key, label, a, b, unit, curve) { const s = slideRow({ label: T(label), min: a, max: b, value: o[key], unit: unit || "", curve: curve, put: function (v) { o[key] = v; } }); rows[key] = s; return s; }, rows = {};
    const btn = function (label, run) { return el("button.btn", { type: "button", onclick: run }, T(label)); };
    const side = el("div.lq-side", el("fieldset", el("legend", T("Tool Options")), line("size", "Brush Size:", 1, 1500, "px", 2), line("density", "Brush Density:", 0, 100), line("pressure", "Brush Pressure:", 1, 100), line("rate", "Brush Rate:", 0, 100)),
        el("fieldset", el("legend", T("Reconstruct Options")), el("div.lq-btns", btn("Reconstruct", function () { keep(); for (let i = 0; i < g.length; i++) { g[i] *= 0.7 + 0.3 * ice[i >> 1]; } draw(); }), btn("Restore All", function () { keep(); g.fill(0); draw(); }))),
        el("fieldset", el("legend", T("Mask Options")), el("div.lq-btns", btn("None", function () { keep(); ice.fill(0); draw(); }), btn("Mask All", function () { keep(); ice.fill(1); draw(); }), btn("Invert All", function () { keep(); for (let i = 0; i < ice.length; i++) { ice[i] = 1 - ice[i]; } draw(); })), el("label.check", el("input", { type: "checkbox", checked: true, onchange: function () { veil = this.checked; draw(); } }), el("span", T("Show Mask")))));
    const apply = async function () {
        if (!moved) { return; }
        const group = {}, f = Float32Array.from(g, function (v) { return v / k; });
        busy(T("Liquify") + "...", null, function () { stopGroup(group); });
        app.busy = true;
        try { const d = await task("liquify", { d: full, w: r.w, h: r.h, max: max, g: f, gw: G, step: STEP / k }, group); if (now() === st) { app.tab.fade = { st: st, label: "Liquify" }; commit("Liquify", t.set(O.mixIn(put0(st), t, r, d))); } } catch (e) { fail(e); } finally { busy(); app.busy = false; }
    };
    // the selection already froze its outside; mixing again would soften the edge twice
    const put0 = function (s) { return Object.assign({}, s, { sel: null }); };
    dialog({
        title: T("Liquify"), cls: "liquify", body: el("div.lq", el("div.lq-tools", buttons), view, side),
        key: function (e) { const q = TOOLS.find(function (z1) { return z1[3] === e.key.toUpperCase(); }), typing = e.target instanceof HTMLInputElement && e.target.type === "text"; if (typing) { return false; } if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { back(); e.preventDefault(); return true; } if ((e.ctrlKey || e.metaKey) && /^[=+\-0]$/.test(e.key)) { if (e.key === "0") { fit(); } else { zoom(e.key === "-" ? 0.5 : 2); } e.preventDefault(); return true; } if (e.key === "[" || e.key === "]") { o.size = Math.max(1, Math.min(1500, Math.round(o.size * (e.key === "[" ? 0.85 : 1.18)))); rows.size.set(o.size); return true; } if (q && !e.ctrlKey && !e.altKey) { pickTool(q[0]); return true; } return false; },
        buttons: [{ label: T("OK"), main: true, run: function () { apply(); return true; } }, { label: T("Cancel"), cancel: true }]
    });
    pickTool("push"); draw(); requestAnimationFrame(fit);
}
