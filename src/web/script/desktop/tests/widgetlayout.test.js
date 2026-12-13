/*
    Tests of the desktop widget layout. Run with: node "web/script/desktop/tests/widgetlayout.test.js"
*/
"use strict";
const assert = require("assert");
const L = require("../widgetlayout.js");

const NAMES = ["weather", "calendar", "clock", "notes"];
const SCREEN = {width: 1920, height: 1080, bottom: 1018};

let failed = 0;
function test(name, fn) {
    try { fn(); console.log("ok   " + name); }
    catch (e) { failed++; console.log("FAIL " + name + "\n     " + e.message); }
}

function layout(options) {
    return L.widgetLayoutNormalize(Object.assign({}, options), NAMES);
}

test("normalize gives the defaults for anything unreadable", () => {
    for (const value of [undefined, null, "", "{not json", "[1,2]", 42, ["tr"]]) {
        const l = L.widgetLayoutNormalize(value, NAMES);
        assert.deepStrictEqual(l.order, NAMES);
        assert.strictEqual(l.corner, "tr");
        assert.strictEqual(l.flow, "column");
        assert.strictEqual(l.spacing, "standard");
        assert.strictEqual(l.windows, "glass");
        assert.ok(L.widgetLayoutIsDefault(l, NAMES));
    }
});

test("normalize keeps known names once and adds the missing ones", () => {
    const l = L.widgetLayoutNormalize(JSON.stringify({order: ["notes", "ghost", "notes", "clock"], corner: "bl", flow: "sideways"}), NAMES);
    assert.deepStrictEqual(l.order, ["notes", "clock", "weather", "calendar"]);
    assert.strictEqual(l.corner, "bl");
    assert.strictEqual(l.flow, "column");
    assert.ok(!L.widgetLayoutIsDefault(l, NAMES));
});

test("move puts a name among the shown ones and the rest at the end", () => {
    const order = ["weather", "calendar", "clock", "notes"];
    const shown = ["weather", "clock", "notes"];
    assert.deepStrictEqual(L.widgetLayoutMove(order, shown, "notes", 0), ["notes", "weather", "clock", "calendar"]);
    assert.deepStrictEqual(L.widgetLayoutMove(order, shown, "weather", 9), ["clock", "notes", "weather", "calendar"]);
    assert.deepStrictEqual(L.widgetLayoutMove(order, shown, "clock", -3), ["clock", "weather", "notes", "calendar"]);
});

test("top right column: the first widget in the corner, the next below", () => {
    const r = L.widgetLayoutPlace([{name: "weather"}, {name: "calendar"}], layout({}), SCREEN);
    assert.deepStrictEqual(r.boxes.weather, {x: 1920 - 18 - 344, y: 18, w: 344, h: 164});
    assert.deepStrictEqual(r.boxes.calendar, {x: 1920 - 18 - 344, y: 18 + 164 + 16, w: 344, h: 164});
});

test("two small widgets in a row share a place, left to right", () => {
    const r = L.widgetLayoutPlace([{name: "weather", small: true}, {name: "calendar", small: true}, {name: "clock", small: true}], layout({}), SCREEN);
    const x = 1920 - 18 - 344;
    assert.strictEqual(r.boxes.weather.x, x);
    assert.strictEqual(r.boxes.calendar.x, x + 164 + 16);
    assert.strictEqual(r.boxes.weather.y, r.boxes.calendar.y);
    //Alone on its place: by the right edge
    assert.strictEqual(r.boxes.clock.x, x + 164 + 16);
    assert.strictEqual(r.boxes.clock.y, 18 + 164 + 16);
});

test("a default widget between two small ones keeps them apart", () => {
    const r = L.widgetLayoutPlace([{name: "weather", small: true}, {name: "calendar"}, {name: "clock", small: true}], layout({corner: "tl"}), SCREEN);
    assert.strictEqual(r.boxes.weather.y, 18);
    assert.strictEqual(r.boxes.calendar.y, 18 + 180);
    assert.strictEqual(r.boxes.clock.y, 18 + 360);
    //On the left a lone small widget keeps to the left edge
    assert.strictEqual(r.boxes.weather.x, 18);
    assert.strictEqual(r.boxes.clock.x, 18);
});

test("bottom left column starts above the dock and goes up", () => {
    const r = L.widgetLayoutPlace([{name: "weather"}, {name: "calendar"}], layout({corner: "bl"}), SCREEN);
    const bottom = 1018 - 12;
    assert.deepStrictEqual(r.boxes.weather, {x: 18, y: bottom - 164, w: 344, h: 164});
    assert.strictEqual(r.boxes.calendar.y, bottom - 164 - 180);
});

test("a full column wraps into a new one beside it", () => {
    const short = {width: 1280, height: 600, bottom: 540};
    //(540 - 12 - 18 + 16) / 180 = 2 places a column
    const r = L.widgetLayoutPlace(NAMES.map((name) => ({name})), layout({}), short);
    assert.strictEqual(r.boxes.clock.x, 1280 - 18 - 344 - 360);
    assert.strictEqual(r.boxes.clock.y, 18);
    assert.strictEqual(r.boxes.notes.y, 18 + 180);
});

test("rows go across from the corner and wrap below", () => {
    const narrow = {width: 1100, height: 900, bottom: 840};
    //(1100 - 36 + 16) / 360 = 3 places a row
    const r = L.widgetLayoutPlace(NAMES.map((name) => ({name})), layout({flow: "row", corner: "tr"}), narrow);
    assert.strictEqual(r.boxes.weather.x, 1100 - 18 - 344);
    assert.strictEqual(r.boxes.calendar.x, 1100 - 18 - 344 - 360);
    assert.strictEqual(r.boxes.clock.x, 1100 - 18 - 344 - 720);
    assert.strictEqual(r.boxes.notes.x, 1100 - 18 - 344);
    assert.strictEqual(r.boxes.notes.y, 18 + 180);
});

test("spacing changes the gap, the margin and the default width", () => {
    const r = L.widgetLayoutPlace([{name: "weather"}, {name: "calendar"}], layout({spacing: "roomy", corner: "tl"}), SCREEN);
    assert.deepStrictEqual(r.boxes.weather, {x: 28, y: 28, w: 352, h: 164});
    assert.strictEqual(r.boxes.calendar.y, 28 + 164 + 24);
    assert.strictEqual(L.widgetLayoutSpacing("compact").gap, 10);
});

test("a screen too small for one place still shows one per line", () => {
    const tiny = {width: 300, height: 200, bottom: 150};
    const r = L.widgetLayoutPlace(NAMES.map((name) => ({name})), layout({}), tiny);
    assert.strictEqual(Object.keys(r.boxes).length, 4);
    assert.ok(r.boxes.calendar.x < r.boxes.weather.x);
});

if (failed > 0) {
    console.log(failed + " failed");
    process.exit(1);
}
console.log("all passed");
