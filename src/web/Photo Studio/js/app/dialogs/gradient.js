/*
    Photo Studio - the gradient editor: presets, and a strip with opacity
    stops above and colour stops below. gradientDialog(gradient, done)
*/

import { app, T } from "../state.js";
import { el, dialog, numField, well, iconBtn, hold, pickColor, showMenu } from "../ui.js";
import { gradientStrip, gradientGrid } from "../tools/fill.js";
import { table } from "../../core/gradient.js";
import { css } from "../../core/color.js";
import { addPreset, loadKind, saveKind, resetKind } from "../presets.js";

const W = 380;
export function gradientDialog(g, done) {
    let cur = null, picked = null;
    const strip = el("canvas.ge-strip"), above = el("div.ge-stops.up"), under = el("div.ge-stops.down"), name = el("input.field.wide", { type: "text", spellcheck: "false", oninput: function () { cur.name = name.value; } });
    const smooth = numField({ value: 100, min: 0, max: 100, unit: "%", width: 56, put: function (v) { cur.smooth = v / 100; draw(); } });
    const real = function (c) { return c === "fg" ? app.fg : c === "bg" ? app.bg : c; }, lists = function () { return picked && picked.a !== undefined ? cur.alphas : cur.stops; };
    const op = numField({ value: 100, min: 0, max: 100, unit: "%", width: 56, put: function (v) { if (picked && picked.a !== undefined) { picked.a = v / 100; draw(); } } });
    const at = [0, 1].map(function () { return numField({ value: 0, min: 0, max: 100, unit: "%", width: 56, put: function (v) { if (picked && picked.mid) { picked.of.m = Math.max(0.05, Math.min(0.95, v / 100)); } else if (picked) { picked.p = v / 100; } draw(); } }); });
    const del = [0, 1].map(function () { return el("button.btn", { type: "button", onclick: function () { drop(picked); } }, T("Delete")); });
    const color = well([0, 0, 0], function (c) { if (picked && picked.c) { picked.c = c; draw(); } }, T("Stop color")), kind = iconBtn("down", T("What the stop's color is"), function () { if (picked && picked.c) { showMenu([["fg", "Foreground"], ["bg", "Background"], ["", "User Color"]].map(function (q) { return { label: T(q[1]), on: q[0] ? picked.c === q[0] : typeof picked.c !== "string", run: function () { picked.c = q[0] || real(picked.c); draw(); } }; }), 0, 0, kind); } });
    const rows = [el("div.ge-row", el("span", T("Opacity:")), op, el("span", T("Location:")), at[0], del[0]), el("div.ge-row", el("span", T("Color:")), color, kind, el("span", T("Location:")), at[1], del[1])];
    const take = function (q) { cur = JSON.parse(JSON.stringify(q)); cur.name = T(cur.name || "Custom"); if (!cur.alphas || cur.alphas.length < 2) { cur.alphas = [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }]; } picked = null; name.value = cur.name; smooth.set((cur.smooth === undefined ? 1 : cur.smooth) * 100); draw(); };
    function drop(s) { const l = lists(); if (s && !s.mid && l.length > 2) { l.splice(l.indexOf(s), 1); picked = null; draw(); } }
    const place = function (e) { const r = strip.getBoundingClientRect(); return { u: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), y: e.clientY }; };
    // drags a stop along; pulled away from the strip it is taken off
    const drag = function (s, list) {
        let gone = false;
        const y0 = strip.getBoundingClientRect();
        hold(function (e) {
            const p = place(e), far = list.length > 2 || gone ? p.y < y0.top - 45 || p.y > y0.bottom + 45 : false;
            if (far !== gone) { gone = far; if (gone) { list.splice(list.indexOf(s), 1); } else { list.push(s); } }
            s.p = Math.round(p.u * 1000) / 1000; draw();
        });
    };
    const middles = function (list, box) {
        const l = list.slice().sort(function (a, b) { return a.p - b.p; });
        for (let i = 0; i + 1 < l.length; i++) {
            const a = l[i], b = l[i + 1];
            if (!picked || (picked !== a && picked !== b && picked.of !== a) || b.p - a.p < 0.02) { continue; }
            const m = el("i.ge-mid" + (picked.of === a ? ".on" : ""), { style: "left:" + (a.p + (b.p - a.p) * (a.m === undefined ? 0.5 : a.m)) * 100 + "%", onpointerdown: function (e) { e.stopPropagation(); picked = { mid: true, of: a, a: list === cur.alphas ? 0 : undefined }; draw(); hold(function (ev) { a.m = Math.max(0.05, Math.min(0.95, (place(ev).u - a.p) / (b.p - a.p))); draw(); }); } });
            box.appendChild(m);
        }
    };
    function draw() {
        gradientStrip(cur, W, 24, false, strip);
        [[above, cur.alphas], [under, cur.stops]].forEach(function (q) {
            const top = q[1] === cur.alphas;
            q[0].replaceChildren.apply(q[0], q[1].map(function (s) {
                const c = top ? [255 - s.a * 255, 255 - s.a * 255, 255 - s.a * 255] : real(s.c);
                return el("i.ge-stop" + (picked === s ? ".on" : ""), { style: "left:" + s.p * 100 + "%", onpointerdown: function (e) { e.stopPropagation(); picked = s; if (e.altKey) { const n = JSON.parse(JSON.stringify(s)); q[1].push(n); picked = n; } draw(); drag(picked, q[1]); }, ondblclick: function () { if (!top) { pickColor(T("Stop color"), real(s.c), function (v) { s.c = v; draw(); }); } } }, el("b", { style: "background:" + css(c) }), typeof s.c === "string" ? el("u", s.c === "fg" ? "\u25AA" : "\u25AB") : null);
            }));
            middles(q[1], q[0]);
        });
        const a = picked && picked.a !== undefined, c = picked && !a, pos = picked ? (picked.mid ? (picked.of.m === undefined ? 0.5 : picked.of.m) : picked.p) * 100 : 0;
        op.disabled = !a || picked.mid; if (a && !picked.mid) { op.set(picked.a * 100); }
        color.disabled = kind.disabled = !c || picked.mid; if (c && picked.c) { color.set(real(picked.c)); }
        at[0].disabled = !a; at[1].disabled = !c; at[a ? 0 : 1].set(pos);
        del[0].disabled = !a || picked.mid || cur.alphas.length < 3; del[1].disabled = !c || picked.mid || cur.stops.length < 3;
    }
    // a click beside the strip makes a stop with what the gradient has there
    [[above, true], [under, false]].forEach(function (q) {
        q[0].addEventListener("pointerdown", function (e) {
            const u = place(e).u, t = table(cur, 1001, app.fg, app.bg), i = Math.round(u * 1000) * 4, s = q[1] ? { p: u, a: t[i + 3] / 255, m: 0.5 } : { p: u, c: [Math.round(t[i]), Math.round(t[i + 1]), Math.round(t[i + 2])], m: 0.5 }, l = q[1] ? cur.alphas : cur.stops;
            l.push(s); picked = s; draw(); drag(s, l);
        });
    });
    const grid = el("div.ge-grid"), fill = function () { grid.replaceChildren(gradientGrid(take)); }, menu = iconBtn("menu", T("Presets"), function () { showMenu([{ label: T("Reset Gradients"), run: function () { resetKind("gradients"); fill(); } }, { label: T("Load Gradients..."), run: function () { Promise.resolve(loadKind("gradients")).then(fill); } }, { label: T("Save Gradients..."), run: function () { saveKind("gradients"); } }], 0, 0, menu); });
    fill();
    take(g);
    dialog({
        title: T("Gradient Editor"), side: true, clear: true, cls: "gradient",
        key: function (e) { if ((e.key === "Delete" || e.key === "Backspace") && !(e.target instanceof HTMLInputElement)) { drop(picked); return true; } return false; },
        body: el("div.form", el("fieldset", el("legend", T("Presets")), menu, grid), el("div.form-row", el("span.form-label", T("Name:")), name, el("button.btn", { type: "button", onclick: function () { addPreset("gradients", JSON.parse(JSON.stringify(cur))); fill(); } }, T("New"))),
            el("fieldset", el("legend", T("Gradient Type: Solid")), el("div.ge-row", el("span", T("Smoothness:")), smooth), el("div.ge", above, strip, under), rows)),
        buttons: [{ label: T("OK"), main: true, run: function () { cur.stops.sort(function (a, b) { return a.p - b.p; }); cur.alphas.sort(function (a, b) { return a.p - b.p; }); done(cur); return true; } }, { label: T("Cancel"), cancel: true }]
    });
}
