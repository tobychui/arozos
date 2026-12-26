/*
    Vector Studio - what all tools share

    A tool is an object:
        id, name, icon, key        for the toolbar
        cursor or pointer(ev)      the mouse pointer
        enter, leave               when it is picked and put away
        down, drag, drop, click    a press; drop ends a drag, click is a
                                   press without moving
        hover, dbl, fine           pointer moves, double click, and every
                                   single point of a fast stroke
        draw(ctx)                  what it shows above the drawing
        press(e)                   keys; true when the key was used
        cancel()                   Escape or undo; true when it had work open
        setup()                    its dialog (double click on the button)
    ev holds x, y in the document, sx, sy on the screen, shift, alt, ctrl,
    and from: the event of the press.
*/

import { app, emit, T, keepPrefs } from "../state.js";

export const TOOLS = {};
export function tool(def) { TOOLS[def.id] = def; return def; }

// buttons of the toolbar; the first one of a list shows until another is used
export const GROUPS = [
    ["select"], ["direct", "group"],
    ["wand"], ["lasso"],
    ["pen", "penadd", "pendel", "penconv"], ["type", "areatype", "pathtype"],
    ["line", "arc", "spiral", "grid", "polar"], ["rect", "round", "ellipse", "polygon", "star"],
    ["brush"], ["pencil", "smooth", "patherase"],
    ["blob"], ["eraser", "scissors", "knife"],
    null,
    ["rotate", "reflect"], ["scale", "shear"],
    ["width"], ["free"],
    ["build"], ["gradient"],
    ["eyedrop", "measure"], ["blend"],
    null,
    ["artboard"], ["hand", "zoom"]
];

export function setTool(id) {
    const t = TOOLS[id];
    if (!t || t === app.tool) { return; }
    const old = app.tool;
    if (old && old.leave && app.tab) { old.leave(); }
    app.lastTool = old ? old.id : null;
    app.tool = t;
    if (t.enter && app.tab) { t.enter(old); }
    emit("tool");
}
export function toolName(t) { return T(t.name) + (t.key ? " (" + t.key + ")" : ""); }
export function remember(k, v) { app.prefs[k] = v; keepPrefs(); }
