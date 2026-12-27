/*
    Tests of the mobile home screen layout (../homelayout.js).
    Run from src/: node "web/script/mobile/tests/homelayout.test.js"
*/
const assert = require("assert");
const path = require("path");
const L = require(path.join(__dirname, "..", "homelayout.js"));

let failed = 0;
function test(name, fn){
    try {
        fn();
        console.log("ok   " + name);
    } catch (e) {
        failed++;
        console.log("FAIL " + name + ": " + e.message);
    }
}

const app = (name) => ({type: "app", name: name});
const widget = (name, size) => ({type: "widget", name: name, size: size || "default"});

test("normalize returns null for an unset or broken preference", () => {
    ["", null, undefined, "not json", "[1]", 5].forEach((v) => assert.strictEqual(L.mobileHomeNormalize(v), null));
});

test("normalize drops unknown and repeated items and limits the dock", () => {
    const got = L.mobileHomeNormalize(JSON.stringify({
        home: [widget("clock"), widget("clock", "small"), widget("nothing"), app("Photo"), app("Photo"), {type: "x", name: "y"}, null],
        dock: ["a", "a", 3, "b", "c", "d", "e", "f"],
        align: "sideways"
    }));
    assert.deepStrictEqual(got.home, [widget("clock"), app("Photo")]);
    assert.deepStrictEqual(got.dock, ["a", "b", "c", "d", "e"]);
    assert.strictEqual(got.align, "top");
});

test("an empty home screen stays empty", () => {
    assert.deepStrictEqual(L.mobileHomeNormalize({home: [], dock: [], align: "bottom"}), {home: [], dock: [], align: "bottom"});
});

test("default keeps the old four shortcuts in the dock", () => {
    const got = L.mobileHomeDefault(["Musicify", "", "Notes", "Musicify"], ["Photo"]);
    assert.deepStrictEqual(got.dock, ["Musicify", "Notes"]);
    assert.deepStrictEqual(got.home, [widget("clock")]);
});

test("default dock holds only installed apps when there are no old shortcuts", () => {
    assert.deepStrictEqual(L.mobileHomeDefault(["", "", "", ""], ["Photo", "System Setting"]).dock, ["Photo", "System Setting"]);
});

test("items are placed in order and fill the room beside a small widget", () => {
    const got = L.mobileHomePlace([app("a"), widget("clock"), widget("notes", "small"), app("b"), app("c"), app("d"), app("e"), app("f")], 4);
    assert.deepStrictEqual(got.boxes.map((b) => [b.x, b.y]), [
        [0, 0], [0, 1], [0, 3], [1, 0], [2, 0], [3, 0], [2, 3], [3, 3]
    ]);
    assert.strictEqual(got.rows, 5);
});

test("two small widgets share a row", () => {
    const got = L.mobileHomePlace([widget("notes", "small"), widget("system", "small")], 4);
    assert.deepStrictEqual(got.boxes.map((b) => [b.x, b.y]), [[0, 0], [2, 0]]);
    assert.strictEqual(got.rows, 2);
});

test("metrics keep widgets near their desktop size on a phone", () => {
    const m = L.mobileHomeMetrics(375);
    assert.strictEqual(m.cols, 4);
    assert.ok(Math.abs(m.scale - 1) < 0.02, "scale " + m.scale);
    const box = L.mobileHomeBox({x: 0, y: 0, w: 4, h: 2}, m);
    assert.ok(Math.abs(box.w - 343) < 0.01 && Math.abs(box.h - 164 * m.scale) < 0.01);
    assert.ok(L.mobileHomeMetrics(320).scale < 0.9);
    assert.strictEqual(L.mobileHomeMetrics(1024).cols, 8);
});

const names = (pages) => pages.map((p) => p.items.map((i) => i.name));

test("items that fit stay on one page", () => {
    const items = [widget("clock"), widget("weather")];
    const got = L.mobileHomePaginate(items, 4, 4);
    assert.strictEqual(got.pinned, 0);
    assert.deepStrictEqual(names(got.pages), [["clock", "weather"]]);
    assert.strictEqual(L.mobileHomePaginate([], 4, 4).rows, 0);
});

test("overflow goes to further pages under the pinned first widget", () => {
    const items = [widget("clock"), widget("weather"), widget("system", "small"), widget("storage", "small"), widget("notes")];
    const got = L.mobileHomePaginate(items, 4, 7);
    assert.strictEqual(got.pinned, 1);
    assert.strictEqual(got.pinRows, 2);
    assert.strictEqual(got.rows, 6);
    assert.deepStrictEqual(names(got.pages), [["weather", "system", "storage"], ["notes"]]);
    assert.deepStrictEqual(got.pages[1].boxes, [{x: 0, y: 2, w: 4, h: 2}]);
    got.pages.forEach((p) => assert.ok(p.rows <= 7));
});

test("a short screen pins the clock one row high", () => {
    const got = L.mobileHomePaginate([widget("clock"), widget("weather"), widget("notes")], 4, 3);
    assert.strictEqual(got.compact, true);
    assert.strictEqual(got.pinRows, 1);
    assert.deepStrictEqual(names(got.pages), [["weather"], ["notes"]]);
    assert.deepStrictEqual(got.pages[0].boxes, [{x: 0, y: 1, w: 4, h: 2}]);
});

test("nothing is pinned without room for a widget under it", () => {
    const got = L.mobileHomePaginate([widget("clock"), widget("weather"), widget("notes")], 4, 2);
    assert.strictEqual(got.pinned, 0);
    assert.deepStrictEqual(names(got.pages), [["clock"], ["weather"], ["notes"]]);
});

test("a widget narrower than the screen is not pinned", () => {
    const got = L.mobileHomePaginate([widget("clock"), widget("weather"), widget("notes")], 8, 2);
    assert.strictEqual(got.pinned, 0);
    assert.deepStrictEqual(names(got.pages), [["clock", "weather"], ["notes"]]);
});

test("an item higher than the room still gets a page", () => {
    const got = L.mobileHomePaginate([widget("notes"), widget("system")], 4, 1);
    assert.deepStrictEqual(names(got.pages), [["notes"], ["system"]]);
});

test("only a large clock across the screen leads", () => {
    assert.ok(L.mobileHomeLeadsWithClock([widget("clock")], 4));
    assert.ok(!L.mobileHomeLeadsWithClock([widget("clock", "small")], 4));
    assert.ok(!L.mobileHomeLeadsWithClock([widget("clock")], 8));
    assert.ok(!L.mobileHomeLeadsWithClock([widget("weather")], 4));
    assert.ok(!L.mobileHomeLeadsWithClock([], 4));
});

test("the classic clock is a clock like the digital one", () => {
    assert.deepStrictEqual(L.mobileHomeNormalize({home: [widget("clockclassic", "small")]}).home, [widget("clockclassic", "small")]);
    //Its card would run under the control panel button if it sat higher
    assert.ok(!L.mobileHomeLeadsWithClock([widget("clockclassic")], 4));
    const got = L.mobileHomePaginate([widget("clockclassic"), widget("weather"), widget("notes")], 4, 3);
    assert.strictEqual(got.compact, true);
    assert.deepStrictEqual(names(got.pages), [["weather"], ["notes"]]);
});

test("hands turn with the time", () => {
    const angles = (h, m, s) => L.mobileHomeClockAngles(new Date(2026, 0, 1, h, m, s));
    assert.deepStrictEqual(angles(0, 0, 0), {hour: 0, minute: 0, second: 0});
    assert.deepStrictEqual(angles(15, 0, 0), {hour: 90, minute: 0, second: 0});
    assert.deepStrictEqual(angles(6, 30, 30), {hour: 195.25, minute: 183, second: 180});
});

test("rows count the gaps between them", () => {
    const m = {rowH: 80, gap: 12};
    assert.strictEqual(L.mobileHomeRows(172, m), 2);
    assert.strictEqual(L.mobileHomeRows(171, m), 1);
    assert.strictEqual(L.mobileHomeRows(-5, m), 0);
});

test("move keeps every entry and clamps the place", () => {
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 0, 2), [2, 3, 1]);
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 2, -4), [3, 1, 2]);
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 9, 0), [1, 2, 3]);
});

test("interface modules and input methods cannot be pinned", () => {
    assert.ok(L.mobileHomeIsApp({Name: "Photo", StartDir: "Photo/index.html", Group: "Media"}));
    assert.ok(!L.mobileHomeIsApp({Name: "Desktop", StartDir: "", Group: "Interface Module"}));
    assert.ok(!L.mobileHomeIsApp({Name: "IME", StartDir: "a.html", Group: "IME"}));
    assert.ok(!L.mobileHomeIsApp({Name: "Quick IME", StartDir: "a.html", Group: "Other", HideInLauncher: true}));
    assert.ok(L.mobileHomeIsApp({Name: "Photo", StartDir: "a.html", Group: "Media", HideInLauncher: false}));
});

if (failed > 0){
    process.exit(1);
}
