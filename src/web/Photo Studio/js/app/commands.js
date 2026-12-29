/*
    Photo Studio - commands and the keyboard

    A command has an id, an English label, keys and what it does. Menus,
    buttons and hotkeys all go through run(id). Keys are written like
    "Ctrl+Shift+N"; the user can give a command other ones (prefs.keys).
*/

import { app, T, emit, now, top, keepPrefs } from "./state.js";
import { typing, modalOpen, modalKey, menuOpen, menuKey, closeMenus, popOpen, closePop, toast } from "./ui.js";
import { stage, pickTemp, dragging, redraw } from "./stage.js";

const C = {}, MAC = /Mac|iPhone|iPad/.test(navigator.platform);
// cmd(id, label, keys, run, { off, on, always }); keys: "Ctrl+J" or a list
export function cmd(id, label, keys, run, o) { C[id] = Object.assign({ id: id, label: label, keys: (!keys ? [] : Array.isArray(keys) ? keys : [keys]).map(tidy), run: run }, o); table = null; }
// the modifiers always in the order keyOf writes them
export function tidy(k) { const m = /^((?:(?:Ctrl|Alt|Shift)\+)*)(.+)$/.exec(k); return !m ? k : ["Ctrl+", "Alt+", "Shift+"].filter(function (q) { return m[1].includes(q); }).join("") + m[2]; }
export function commands() { return C; }
export function keysOf(id) { const own = app.prefs.keys[id]; return own !== undefined ? (own ? [own] : []) : C[id] ? C[id].keys : []; }
export function setKey(id, combo) { if (combo === null) { delete app.prefs.keys[id]; } else { app.prefs.keys[id] = tidy(combo); } table = null; keepPrefs(); }
export function isOff(id) { const c = C[id]; return !c || (typeof c.off === "function" ? !!c.off() : c.off === undefined ? !app.tab : !!c.off); }
export function run(id, arg) {
    const c = C[id];
    if (!c || isOff(id)) { return false; }
    // an open transformation or text has to be finished first, unless the command may run with it
    if (!c.always && app.tool && app.tool.modal && app.tool.modal() && !c.view) { if (app.tool.commit) { app.tool.commit(); } if (isOff(id)) { return false; } }
    try { const r = c.run(arg); if (r && r.catch) { r.catch(fail); } } catch (e) { fail(e); }
    return true;
}
export function fail(e) { if (e && e.quiet) { return; } console.error(e); toast(T("That did not work: %1", T(e && e.message || String(e))), true); }
export function item(id, o) { const c = C[id] || { label: id }; return Object.assign({ label: T(c.label), key: pretty(keysOf(id)[0]), run: function () { run(id); }, off: function () { return isOff(id); }, on: c.on }, o); }
export function pretty(k) { return !k ? "" : MAC ? k.replace(/Ctrl\+/, "\u2318").replace(/Alt\+/, "\u2325").replace(/Shift\+/, "\u21E7") : (function (m) { return m ? ["Alt+", "Shift+", "Ctrl+"].filter(function (q) { return m[1].includes(q); }).join("") + m[2] : k; })(/^((?:(?:Ctrl|Alt|Shift)\+)*)(.+)$/.exec(k)).replace(/^(.*\+)?=$/, "$1+").replace(/ArrowUp/, "Up").replace(/ArrowDown/, "Down").replace(/ArrowLeft/, "Left").replace(/ArrowRight/, "Right"); }
// "Undo (Ctrl+Z)" for a tooltip
export function tip(id) { const c = C[id], k = pretty(keysOf(id)[0]); return T(c.label) + (k ? " (" + k + ")" : ""); }

const CODES = { Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'", Backquote: "`", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Space: "Space", NumpadAdd: "=", NumpadSubtract: "-", NumpadDecimal: "." };
export function keyOf(e) {
    let k = e.key;
    if (/^[a-z]$/i.test(k)) { k = k.toUpperCase(); } else if (/^Key[A-Z]$/.test(e.code || "")) { k = e.code[3]; } else if (/^(Digit|Numpad)\d$/.test(e.code || "")) { k = e.code.slice(-1); } else if (CODES[e.code]) { k = CODES[e.code]; } else if (k === "Backspace") { k = "Delete"; }
    return (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + k;
}
let table = null;
function find(k) { if (!table) { table = {}; Object.keys(C).forEach(function (id) { keysOf(id).forEach(function (q) { if (!table[q]) { table[q] = id; } }); }); } return table[k]; }
export function ownerOf(k) { return find(k); }

/* ---------- pressing keys ---------- */

const letters = {};
// tools with their letter: { B: [[tool, ...]] } in the order of the toolbox
export function setLetters(o) { Object.assign(letters, o); }
let pick = null;
export function setPick(fn) { pick = fn; }
let digits = "", digitAt = 0;
const handlers = [];
// fn(e, key) -> true when it used the key; asked before the commands
export function onKey(fn) { handlers.push(fn); }

function mods(e) { const k = stage.keys; k.ctrl = e.ctrlKey || e.metaKey; k.alt = e.altKey; k.shift = e.shiftKey; }
function press(e) {
    if (e.isComposing || e.keyCode === 229) { return; }
    mods(e);
    if (menuOpen()) { if (!menuKey(e, app.nextMenu)) { return; } e.preventDefault(); return; }
    if (modalOpen()) { if (e.target === document.body) { e.preventDefault(); if (modalKey(e)) { return; } } if (e.key === " ") { space(true, e); } else { pickTemp(); } if (/^(Ctrl\+(=|-|0|1))$/.test(keyOf(e))) { const id = find(keyOf(e)); if (id) { e.preventDefault(); run(id); } } return; }
    if (typing(e)) { return; }
    const t = app.tool, k = keyOf(e);
    if (e.key === "Escape" && popOpen()) { closePop(); return; }
    let used = false;
    try { used = !!(t && t.key && app.tab && t.key(e, k)); } catch (x) { used = true; fail(x); }
    if (!used && t && t.modal && t.modal() && !e.repeat && /^(Enter|Escape)$/.test(k)) { used = true; try { t[k === "Enter" ? "commit" : "cancel"](); } catch (x) { fail(x); } }
    if (used) { e.preventDefault(); return; }
    if (e.key === " " && !e.repeat) { e.preventDefault(); space(true, e); return; }
    if (e.key === " ") { e.preventDefault(); return; }
    if (/^(Control|Alt|Shift|Meta)$/.test(e.key)) { if (e.key === "Alt") { e.preventDefault(); } pickTemp(); redraw("over"); return; }
    if (dragging() && !/^(Escape)$/.test(e.key)) { e.preventDefault(); return; }
    for (const h of handlers) { if (h(e, k)) { e.preventDefault(); return; } }
    const id = find(k);
    // the paste key of the browser is left to it: only the paste event it
    // fires carries what is on the system clipboard (see files.js)
    if (id === "paste" && k === "Ctrl+V" && (!MAC || e.metaKey)) { if (e.repeat) { e.preventDefault(); } else { stage.temp = null; } return; }
    if (id) { e.preventDefault(); if (e.repeat && !C[id].repeat) { return; } stage.temp = null; run(id); return; }
    const m = /^(Shift\+)?([A-Z])$/.exec(k);
    if (m && letters[m[2]] && pick) { e.preventDefault(); if (!e.repeat) { pick(letters[m[2]], !!m[1]); } return; }
    // numbers: opacity, two in a row for exact values
    const d = /^(Shift\+)?(\d)$/.exec(k);
    if (d && app.tab) { e.preventDefault(); const t0 = Date.now(); digits = t0 - digitAt < 600 ? (digits + d[2]).slice(-2) : d[2]; digitAt = t0; const v = digits.length === 1 ? (digits === "0" ? 100 : +digits * 10) : +digits; emit("digit", { v: v, shift: !!d[1] }); return; }
    if (k === "F1" || /^Ctrl\+(S|P|D|O|F|G|H|J|K|L|U|E|B|I)$/.test(k)) { e.preventDefault(); }
}
function space(on) { stage.keys.space = on; pickTemp(); }
function release(e) {
    mods(e);
    if (e.key === " ") { space(false, e); }
    if (e.key === "Alt") { e.preventDefault(); }
    const t = app.tool;
    if (t && t.keyup && app.tab) { t.keyup(e); }
    pickTemp();
    redraw("over");
}
export function initKeys() {
    addEventListener("keydown", press);
    addEventListener("keyup", release);
    addEventListener("blur", function () { Object.assign(stage.keys, { space: false, ctrl: false, alt: false, shift: false }); closeMenus(); pickTemp(); });
}
export { now, top };
