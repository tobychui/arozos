/*
    Photo Studio - the Character and Paragraph panels
*/

import { app, T } from "../state.js";
import { el, icon, numField, select, toggle, toggles, check, well, scrub } from "../ui.js";
import { panel } from "../dock.js";
import { textNow, fontPicker, stylePicker, sizeField, AAS } from "../tools/type.js";

const field = function (ic, title, o, put) { const f = numField(Object.assign({ value: 0, title: T(title), width: 62, put: put }, o)); return { node: el("label.ch-f", { title: T(title) }, scrub(icon(ic), f, o), f), set: f.set, box: f }; };
panel({
    id: "char", name: "Character", icon: "char", on: "opt doc tab presets color", calm: true,
    menu: function () { return [{ label: T("Reset Character"), run: function () { app.textStyle({ bold: false, italic: false, under: false, strike: false, track: 0, lead: 0, hs: 100, vs: 100, base: 0, caps: "", pos: "" }, "Reset Character"); } }]; },
    build: function (body) {
        const set = function (k, name) { return function (v) { app.textStyle({ [k]: v }, name, "t" + k); }; };
        const font = fontPicker(150), style = stylePicker(90), size = sizeField(56);
        const lead = numField({ value: null, min: 0, max: 5000, digits: 2, unit: "pt", width: 62, title: T("Set the leading"), from: function () { return Math.round(textNow().run.size * 1.2); }, put: function (v) { app.textStyle({ lead: v }, "Set Leading", "tlead"); }, none: function () { app.textStyle({ lead: 0 }, "Set Leading"); } });
        // an empty leading field means automatic
        lead.placeholder = T("(Auto)");
        const F = {
            vs: field("chvs", "Vertically scale", { min: 1, max: 1000, unit: "%" }, set("vs", "Vertical Scale")), hs: field("chhs", "Horizontally scale", { min: 1, max: 1000, unit: "%" }, set("hs", "Horizontal Scale")),
            track: field("chtrack", "Set the tracking for the selected characters", { min: -1000, max: 10000 }, set("track", "Set Tracking")), base: field("chbase", "Set the baseline shift", { min: -5000, max: 5000, digits: 2, unit: "pt" }, set("base", "Set Baseline Shift"))
        };
        const color = well([0, 0, 0], function (c) { app.textStyle({ color: c }, "Set Text Color", "tcolor"); }, T("Set the text color"));
        const B = [["bold", "chbold", "Faux Bold"], ["italic", "chitalic", "Faux Italic"], ["caps:all", "chcaps", "All Caps"], ["caps:small", "chsmall", "Small Caps"], ["pos:super", "chsuper", "Superscript"], ["pos:sub", "chsub", "Subscript"], ["under", "chunder", "Underline"], ["strike", "chstrike", "Strikethrough"]].map(function (q) {
            const p = q[0].split(":"), b = toggle(q[1], T(q[2]), false, function (v) { app.textStyle({ [p[0]]: p[1] ? v ? p[1] : "" : v }, q[2]); });
            b.fresh = function (n) { b.set(p[1] ? n.run[p[0]] === p[1] : !!n.run[p[0]]); };
            return b;
        });
        const aa = select(AAS.map(function (q) { return [q[0], T(q[1])]; }), "sharp", function (v) { app.editText({ aa: v }, "Anti-Alias"); }, T("Set the anti-aliasing method"));
        body.append(el("div.ch-row", font, style), el("div.ch-grid", el("label.ch-f", icon("chsize"), size), el("label.ch-f", { title: T("Set the leading") }, scrub(icon("chlead"), lead, { min: 0 }), lead), F.vs.node, F.hs.node, F.track.node, F.base.node), el("div.ch-row", el("span.dim", T("Color:")), color, el("span.grow"), icon("aa"), aa), el("div.ch-btns", B));
        return function () {
            const n = textNow(), r = n.run, m = n.mixed, put = function (f, k, v) { if (document.activeElement !== f.box) { f.set(m[k] ? null : v); } };
            font.fresh(); style.fresh(); size.fresh();
            if (document.activeElement !== lead) { lead.set(m.lead || !r.lead ? null : r.lead); }
            put(F.vs, "vs", r.vs); put(F.hs, "hs", r.hs); put(F.track, "track", r.track); put(F.base, "base", r.base);
            color.set(r.color || app.fg); aa.set(n.aa);
            B.forEach(function (b) { b.fresh(n); });
        };
    }
});
panel({
    id: "para", name: "Paragraph", icon: "para", on: "opt doc tab", calm: true,
    menu: function () { return [{ label: T("Reset Paragraph"), run: function () { app.textPara({ align: "left", first: 0, start: 0, end: 0, before: 0, after: 0, hyph: true }, "Reset Paragraph"); } }]; },
    build: function (body) {
        const al = toggles([["left", "left", T("Left align text")], ["center", "center", T("Center text")], ["right", "rightal", T("Right align text")], ["jleft", "jleft", T("Justify last left")], ["jcenter", "jcenter", T("Justify last centered")], ["jright", "jright", T("Justify last right")], ["jall", "jall", T("Justify all")]], "left", function (v) { app.textPara({ align: v }, "Alignment"); });
        const f = function (k, ic, title, min) { return field(ic, title, { min: min, max: 1296, digits: 2, unit: "pt" }, function (v) { app.textPara({ [k]: v }, title, "p" + k); }); };
        const F = { start: f("start", "paleft", "Indent left margin", -1296), end: f("end", "paright", "Indent right margin", -1296), first: f("first", "pafirst", "Indent first line", -1296), before: f("before", "pabefore", "Add space before paragraph", 0), after: f("after", "paafter", "Add space after paragraph", 0) };
        const hy = check(T("Hyphenate"), true, function (v) { app.textPara({ hyph: v }, "Hyphenate"); });
        body.append(el("div.ch-btns", al), el("div.ch-grid", F.start.node, F.end.node, F.first.node, el("span"), F.before.node, F.after.node), el("div.ch-row", hy));
        return function () { const n = textNow(), p = n.para; al.set(n.mixed.align ? "" : p.align); Object.keys(F).forEach(function (k) { if (document.activeElement !== F[k].box) { F[k].set(n.mixed[k] ? null : p[k]); } }); hy.set(p.hyph !== false); };
    }
});
