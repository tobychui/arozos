/*
    ArozOS Mobile - Home screen layout

    What is on the home screen of mobile.html and where it goes. Shared by
    the home screen (script/mobile/home.js) and its settings page
    (SystemAO/desktop/settings/mobile_ux.html), so the preview shows what
    the phone will do. No DOM access.

    Kept as the desktop preference "mobile-home", a JSON object:

        home    items of the home screen, in order:
                {type: "widget", name: "clock", size: "default"|"small"}
                {type: "app", name: "<module name>"}
        dock    module names of the dock, at most MOBILE_HOME_DOCK_MAX
        align   "top", "center" or "bottom": where the items sit while they
                do not fill the screen

    The grid has 4 columns (8 on a wide screen). An app takes one cell, a
    small widget 2x2 and a default widget 4x2. Items are placed in order,
    each in the first free place, so apps fill the room beside a small
    widget and no holes are left.

    Declared with var and function so the settings page can load this file
    again each time it is opened. Run the tests with:
    node "web/script/mobile/tests/homelayout.test.js"
*/

var MOBILE_HOME_PREF = "mobile-home";

//Widgets of the home screen: the clock, then desktop widgets (widgets.js)
var MOBILE_HOME_WIDGETS = ["clock", "weather", "calendar", "notes", "system", "storage", "raid"];

var MOBILE_HOME_DOCK_MAX = 5;

var MOBILE_HOME_ALIGN = ["top", "center", "bottom"];

//The dock of an account that never chose one (only the installed ones are used)
var MOBILE_HOME_DEFAULT_DOCK = ["File Manager", "Photo", "Musicify", "System Setting"];

//Height of a desktop widget, which home screen widgets are scaled from
var MOBILE_HOME_WIDGET_UNIT = 164;

//One key per item: an app or widget is on the home screen once
function mobileHomeKey(item){
    return item.type + ":" + item.name;
}

/*
    A layout from a stored value (JSON text or an object). Returns null when
    there is nothing stored or it cannot be read, so the caller can build the
    default one. Unknown widgets and repeated items are dropped.
*/
function mobileHomeNormalize(value){
    var raw = value;
    if (typeof raw === "string"){
        try {
            raw = JSON.parse(raw);
        } catch (e) {
            return null;
        }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)){
        return null;
    }
    var layout = {home: [], dock: [], align: "top"};
    var seen = {};
    (Array.isArray(raw.home) ? raw.home : []).forEach(function(item){
        if (!item || typeof item.name !== "string" || item.name === ""){
            return;
        }
        var clean;
        if (item.type === "widget" && MOBILE_HOME_WIDGETS.indexOf(item.name) >= 0){
            clean = {type: "widget", name: item.name, size: item.size === "small" ? "small" : "default"};
        } else if (item.type === "app"){
            clean = {type: "app", name: item.name};
        } else {
            return;
        }
        if (!seen[mobileHomeKey(clean)]){
            seen[mobileHomeKey(clean)] = true;
            layout.home.push(clean);
        }
    });
    (Array.isArray(raw.dock) ? raw.dock : []).forEach(function(name){
        if (typeof name === "string" && name !== "" && layout.dock.indexOf(name) < 0 && layout.dock.length < MOBILE_HOME_DOCK_MAX){
            layout.dock.push(name);
        }
    });
    if (MOBILE_HOME_ALIGN.indexOf(raw.align) >= 0){
        layout.align = raw.align;
    }
    return layout;
}

/*
    The layout of an account that has none saved: the clock, and in the dock
    the four shortcuts picked before this layout existed (preferences
    ao/mobile/shorcut/1-4), else a few common apps.

    installed: module names, or null when unknown
*/
function mobileHomeDefault(oldShortcuts, installed){
    var dock = (oldShortcuts || []).filter(function(name, i, all){
        return typeof name === "string" && name !== "" && all.indexOf(name) === i;
    });
    if (dock.length === 0){
        dock = MOBILE_HOME_DEFAULT_DOCK.filter(function(name){
            return !installed || installed.indexOf(name) >= 0;
        });
    }
    return {
        home: [{type: "widget", name: "clock", size: "default"}],
        dock: dock.slice(0, MOBILE_HOME_DOCK_MAX),
        align: "top"
    };
}

//Cells an item takes: {w, h}
function mobileHomeSpan(item){
    if (item.type !== "widget"){
        return {w: 1, h: 1};
    }
    return item.size === "small" ? {w: 2, h: 2} : {w: 4, h: 2};
}

/*
    Where the items go on a grid of cols columns: the first free place for
    each, in order. Returns {boxes: [{x, y, w, h}], rows}, boxes in the
    order of the items, in cells.
*/
function mobileHomePlace(items, cols){
    var used = {};
    var rows = 0;
    var free = function(x, y, w, h){
        for (var i = x; i < x + w; i++){
            for (var j = y; j < y + h; j++){
                if (used[i + "," + j]){
                    return false;
                }
            }
        }
        return true;
    };
    var boxes = items.map(function(item){
        var span = mobileHomeSpan(item);
        var w = Math.min(span.w, cols);
        for (var y = 0; ; y++){
            for (var x = 0; x + w <= cols; x++){
                if (!free(x, y, w, span.h)){
                    continue;
                }
                for (var i = x; i < x + w; i++){
                    for (var j = y; j < y + span.h; j++){
                        used[i + "," + j] = true;
                    }
                }
                rows = Math.max(rows, y + span.h);
                return {x: x, y: y, w: w, h: span.h};
            }
        }
    });
    return {boxes: boxes, rows: rows};
}

/*
    Sizes in px for a screen of this width. A small widget is scale times a
    desktop widget, so a row is half of that (less the gap).
*/
function mobileHomeMetrics(screenWidth){
    var cols = screenWidth >= 700 ? 8 : 4;
    var pad = 16, gap = 12;
    var width = Math.max(240, Math.min(screenWidth - pad * 2, cols === 8 ? 900 : 560));
    var colW = (width - gap * (cols - 1)) / cols;
    var scale = Math.min(1.2, (colW * 2 + gap) / MOBILE_HOME_WIDGET_UNIT);
    var rowH = (MOBILE_HOME_WIDGET_UNIT * scale - gap) / 2;
    return {
        cols: cols, pad: pad, gap: gap, width: width, colW: colW, scale: scale, rowH: rowH,
        icon: Math.round(Math.max(40, Math.min(62, rowH - 20)))
    };
}

//A box of mobileHomePlace in px: {x, y, w, h}
function mobileHomeBox(box, m){
    return {
        x: box.x * (m.colW + m.gap),
        y: box.y * (m.rowH + m.gap),
        w: box.w * m.colW + (box.w - 1) * m.gap,
        h: box.h * m.rowH + (box.h - 1) * m.gap
    };
}

//A copy of the list with the entry at from moved to place to
function mobileHomeMove(list, from, to){
    var copy = list.slice();
    if (from < 0 || from >= copy.length){
        return copy;
    }
    var item = copy.splice(from, 1)[0];
    copy.splice(Math.max(0, Math.min(copy.length, to)), 0, item);
    return copy;
}

//Modules that can be pinned: not interfaces (Desktop, ...) or input methods
function mobileHomeIsApp(mod){
    return !!(mod && mod.Name && mod.StartDir) && mod.Group !== "Interface Module" && mod.Group !== "IME";
}

if (typeof module !== "undefined" && module.exports){
    module.exports = {
        MOBILE_HOME_WIDGETS: MOBILE_HOME_WIDGETS,
        MOBILE_HOME_DOCK_MAX: MOBILE_HOME_DOCK_MAX,
        mobileHomeKey: mobileHomeKey,
        mobileHomeNormalize: mobileHomeNormalize,
        mobileHomeDefault: mobileHomeDefault,
        mobileHomeSpan: mobileHomeSpan,
        mobileHomePlace: mobileHomePlace,
        mobileHomeMetrics: mobileHomeMetrics,
        mobileHomeBox: mobileHomeBox,
        mobileHomeMove: mobileHomeMove,
        mobileHomeIsApp: mobileHomeIsApp
    };
}
