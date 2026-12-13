/*
    ArozOS Desktop - Widget layout

    Where the desktop widgets go. Shared by the desktop (widgets.js) and the
    arrangement preview of System Settings > Desktop > Widgets
    (SystemAO/desktop/settings/widgets.html), so the preview shows what the
    desktop will do. No DOM access: screen sizes come in, boxes go out.

    A layout is kept as the desktop preference "widget-layout", a JSON
    object (widgetLayoutNormalize fills in what is missing):

        order       widget names; the first one sits in the corner
        corner      "tr", "tl", "br" or "bl"
        flow        "column": widgets go down (up, from a bottom corner)
                    and a new column starts beside them when the screen is
                    full; "row": they go across, a new row below (above)
        spacing     "compact", "standard" or "roomy": the gap between the
                    widgets and their margin to the screen edges
        windows     while a window is open: "glass" (translucent), "solid"
                    (as they are) or "hide"

    Widgets come in two sizes on a grid of WIDGET_LAYOUT_UNIT squares: a
    default widget is two squares wide, a small one a single square. Two
    small widgets in a row of the order share a place; a small one alone
    keeps to the side of the corner.

    Declared with var and function so the settings page can load this file
    again each time it is opened. Run the tests with:
    node "web/script/desktop/tests/widgetlayout.test.js"
*/

var WIDGET_LAYOUT_UNIT = 164;

var WIDGET_LAYOUT_DEFAULTS = {
    corner: "tr",
    flow: "column",
    spacing: "standard",
    windows: "glass"
};

var WIDGET_LAYOUT_CHOICES = {
    corner: ["tr", "tl", "br", "bl"],
    flow: ["column", "row"],
    spacing: ["compact", "standard", "roomy"],
    windows: ["glass", "solid", "hide"]
};

//Gap between widgets and margin to the screen edges, in px
function widgetLayoutSpacing(spacing){
    switch (spacing){
        case "compact": return {gap: 10, margin: 12};
        case "roomy": return {gap: 24, margin: 28};
        default: return {gap: 16, margin: 18};
    }
}

/*
    A layout from a stored value (JSON text or an object, anything else
    gives the defaults). names is every widget, in the default order: the
    order keeps the known names once each and ends with the missing ones.
*/
function widgetLayoutNormalize(value, names){
    var raw = value;
    if (typeof raw === "string"){
        try {
            raw = JSON.parse(raw);
        } catch (e) {
            raw = null;
        }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)){
        raw = {};
    }
    var layout = {order: []};
    var seen = {};
    (Array.isArray(raw.order) ? raw.order : []).forEach(function(name){
        if (names.indexOf(name) >= 0 && !seen[name]){
            seen[name] = true;
            layout.order.push(name);
        }
    });
    names.forEach(function(name){
        if (!seen[name]){
            layout.order.push(name);
        }
    });
    Object.keys(WIDGET_LAYOUT_CHOICES).forEach(function(key){
        layout[key] = WIDGET_LAYOUT_CHOICES[key].indexOf(raw[key]) >= 0 ? raw[key] : WIDGET_LAYOUT_DEFAULTS[key];
    });
    return layout;
}

//True when the layout is the one a new account has
function widgetLayoutIsDefault(layout, names){
    if (layout.order.join(",") !== names.join(",")){
        return false;
    }
    return Object.keys(WIDGET_LAYOUT_DEFAULTS).every(function(key){
        return layout[key] === WIDGET_LAYOUT_DEFAULTS[key];
    });
}

/*
    The order with one name moved to another place among the shown ones
    (index counts only the names in shown). Names not shown keep their
    place relative to each other at the end, so one turned on later joins
    after the arranged ones.
*/
function widgetLayoutMove(order, shown, name, index){
    var visible = order.filter(function(n){ return shown.indexOf(n) >= 0 && n !== name; });
    var hidden = order.filter(function(n){ return shown.indexOf(n) < 0 && n !== name; });
    index = Math.max(0, Math.min(visible.length, index));
    visible.splice(index, 0, name);
    return visible.concat(hidden);
}

/*
    Boxes of the widgets on a screen.

    items   [{name, small}], in the order to place them (the shown widgets
            of layout.order)
    layout  a normalized layout (corner, flow, spacing are used)
    screen  {width, height, bottom}: bottom is where the free area ends
            (the top of the dock), height when nothing is in the way

    Returns {boxes: {name: {x, y, w, h}}, gap, margin}, in screen px.
*/
function widgetLayoutPlace(items, layout, screen){
    var unit = WIDGET_LAYOUT_UNIT;
    var space = widgetLayoutSpacing(layout.spacing);
    var gap = space.gap;
    var wide = unit * 2 + gap;
    var area = {
        left: space.margin,
        top: space.margin,
        right: screen.width - space.margin,
        bottom: (screen.bottom > 0 ? screen.bottom : screen.height) - Math.round(space.margin * 2 / 3)
    };

    //Places: a default widget, or one or two small ones side by side
    var places = [];
    var open = null;
    items.forEach(function(item){
        if (item.small){
            if (open){
                open.push(item);
                open = null;
            } else {
                open = [item];
                places.push(open);
            }
        } else {
            open = null;
            places.push([item]);
        }
    });

    var right = layout.corner === "tr" || layout.corner === "br";
    var bottom = layout.corner === "br" || layout.corner === "bl";
    var perLine = layout.flow === "row" ?
        Math.max(1, Math.floor((area.right - area.left + gap) / (wide + gap))) :
        Math.max(1, Math.floor((area.bottom - area.top + gap) / (unit + gap)));

    var boxes = {};
    places.forEach(function(place, i){
        var line = Math.floor(i / perLine);
        var step = i % perLine;
        //Steps away from the corner, sideways and up or down
        var across = layout.flow === "row" ? step : line;
        var down = layout.flow === "row" ? line : step;
        var x = right ? area.right - across * (wide + gap) - wide : area.left + across * (wide + gap);
        var y = bottom ? area.bottom - down * (unit + gap) - unit : area.top + down * (unit + gap);
        if (!place[0].small){
            boxes[place[0].name] = {x: x, y: y, w: wide, h: unit};
            return;
        }
        //Small ones read left to right; one alone keeps to the corner's side
        var first = (place.length == 1 && right) ? 1 : 0;
        place.forEach(function(item, k){
            boxes[item.name] = {x: x + (first + k) * (unit + gap), y: y, w: unit, h: unit};
        });
    });
    return {boxes: boxes, gap: gap, margin: space.margin};
}

if (typeof module !== "undefined" && module.exports){
    module.exports = {
        WIDGET_LAYOUT_UNIT: WIDGET_LAYOUT_UNIT,
        WIDGET_LAYOUT_DEFAULTS: WIDGET_LAYOUT_DEFAULTS,
        widgetLayoutSpacing: widgetLayoutSpacing,
        widgetLayoutNormalize: widgetLayoutNormalize,
        widgetLayoutIsDefault: widgetLayoutIsDefault,
        widgetLayoutMove: widgetLayoutMove,
        widgetLayoutPlace: widgetLayoutPlace
    };
}
