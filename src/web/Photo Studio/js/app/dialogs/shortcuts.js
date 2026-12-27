/*
    Photo Studio - keyboard shortcuts, help and about
*/

import { T, app } from "../state.js";
import { el, dialog, select, toast, ask } from "../ui.js";
import { commands, keysOf, setKey, keyOf, ownerOf, pretty, tidy } from "../commands.js";

const TAKEN = /^Ctrl\+(Shift\+)?[NTW]$/;
export function shortcutsDialog() {
    const C = commands(), list = el("div.sc-list"), find = el("input.text", { type: "search", placeholder: T("Search"), oninput: function () { draw(); } });
    let picked = null;
    const draw = function () {
        const q = find.value.trim().toLowerCase();
        list.replaceChildren.apply(list, Object.keys(C).filter(function (id) { return !C[id].hidden && (!q || T(C[id].label).toLowerCase().includes(q) || pretty(keysOf(id)[0]).toLowerCase().includes(q)); }).map(function (id) {
            const k = el("span.sc-key", keysOf(id).map(pretty).join(", "));
            return el("button.sc-row" + (picked === id ? ".on" : "") + (app.prefs.keys[id] !== undefined ? ".own" : ""), { type: "button", onclick: function () { picked = picked === id ? null : id; draw(); const b = list.querySelector(".on"); if (b) { b.focus(); } } }, el("span.grow", T(C[id].label).replace(/\.\.\.$/, "")), picked === id ? el("span.sc-key.wait", T("Press the new keys")) : k);
        }));
    };
    const take = function (e) {
        if (!picked || e.target === find || /^(Control|Alt|Shift|Meta|Escape|Tab)$/.test(e.key)) { return false; }
        e.preventDefault();
        const k = tidy(keyOf(e)), id = picked, was = ownerOf(k);
        if (/^(Backspace|Delete)$/.test(e.key)) { setKey(id, ""); picked = null; draw(); return true; }
        if (TAKEN.test(k)) { toast(T("The browser keeps %1 for itself.", pretty(k)), true); return true; }
        if (/^(Shift\+)?[A-Z0-9]$/.test(k)) { toast(T("Single letters and numbers belong to the tools."), true); return true; }
        const set = function () { if (was && was !== id) { setKey(was, ""); } setKey(id, k); picked = null; draw(); };
        if (was && was !== id) { ask(T("Keyboard Shortcuts"), T("%1 belongs to \u201C%2\u201D. Use it here instead?", pretty(k), T(C[was].label)), T("OK"), set); } else { set(); }
        return true;
    };
    dialog({ title: T("Keyboard Shortcuts"), side: true, cls: "keys", key: take, body: el("div.form", find, list, el("p.note", T("Click a command and press its new keys. Delete takes the keys away."))), buttons: [{ label: T("Done"), main: true }], foot: [el("button.btn", { type: "button", onclick: function () { if (picked) { setKey(picked, null); picked = null; draw(); } } }, T("Use Default")), el("button.btn", { type: "button", onclick: function () { ask(T("Keyboard Shortcuts"), T("Set all shortcuts back to their defaults?"), T("OK"), function () { Object.keys(app.prefs.keys).forEach(function (id) { setKey(id, null); }); draw(); }); } }, T("Reset All"))] });
    draw();
}

const TOOLS = [["V", "Move"], ["M", "Marquee"], ["L", "Lasso"], ["W", "Quick Selection, Magic Wand"], ["C", "Crop"], ["I", "Eyedropper, Ruler, Note, Count"], ["J", "Healing"], ["B", "Brush, Pencil"], ["S", "Clone Stamp"], ["Y", "History Brush"], ["E", "Eraser"], ["G", "Gradient, Paint Bucket"], ["O", "Dodge, Burn, Sponge"], ["P", "Pen"], ["T", "Type"], ["A", "Path Selection"], ["U", "Shapes"], ["H", "Hand"], ["R", "Rotate View"], ["Z", "Zoom"], ["D", "Default colors"], ["X", "Switch colors"], ["Q", "Quick Mask"], ["F", "Screen mode"], ["Tab", "Hide the panels"]];
const HOW = [["Space + drag", "Move the picture"], ["Ctrl+Space, Alt+Space", "Zoom in, zoom out"], ["Alt + mouse wheel", "Zoom at the pointer"], ["Shift + letter", "The next tool of the same group"], ["[ and ]", "Smaller and larger brush"], ["Shift+[ and Shift+]", "Softer and harder brush"], ["Alt + right mouse button + drag", "Brush size (across) and hardness (up, down)"], ["0 to 9", "Opacity of the tool or the layer"], ["Shift + click", "A straight stroke from the last place"], ["Alt + click", "Pick a color, or set the source of a stamp"], ["Alt+Backspace, Ctrl+Backspace", "Fill with the foreground or background color"], ["Ctrl + click on a thumbnail", "Select what is on the layer"], ["Alt + click between two layers", "Clip the upper one to the lower one"], ["Alt + click on an eye", "Show only this layer"], ["Alt + click on a mask", "Show the mask itself"]];
export function helpDialog() {
    const table = function (l) { return el("div.help-list", l.map(function (q) { return el("div", el("kbd", T(q[0])), el("span", T(q[1]))); })); }, pages = {
        tools: function () { return table(TOOLS); }, how: function () { return table(HOW); },
        browser: function () { return el("div", el("p", T("Browsers keep Ctrl+N, Ctrl+W and Ctrl+T for themselves. Use Alt+N, Alt+W and Alt+T here, or full screen (press F twice), where most browsers let the app have them.")), el("p", T("Every command can get other keys under Edit > Keyboard Shortcuts."))); },
        files: function () { return el("div", el("p", T("PSD and PSB files keep everything editable. Other formats keep one flat picture; OpenRaster keeps layers as pixels.")), el("p", T("Raw files of a camera open in the Raw step first, where light and color are set before the picture becomes a document.")), el("p", T("CMYK, Lab and Indexed files are converted to RGB when they are opened, and 32 bit files to 16 bit."))); }
    };
    const body = el("div.help-body"), show = function (k) { body.replaceChildren(pages[k]()); };
    show("how");
    dialog({ title: T("Photo Studio Help"), side: true, cls: "help", body: el("div.form", select([["how", T("Mouse and keyboard")], ["tools", T("Tools")], ["files", T("Files")], ["browser", T("Browser")]], "how", show), body), buttons: [{ label: T("Done"), main: true }] });
}
export function aboutDialog() { dialog({ title: T("About Photo Studio"), cls: "about", body: el("div.about", el("img", { src: "img/module_icon.svg", width: 72, height: 72, alt: "" }), el("div", el("h2", "Photo Studio"), el("p", T("Layered photo editing for ArozOS")), el("p.dim", T("Version %1", "1.0")), el("p.dim", "GPLv3"))) }); }
