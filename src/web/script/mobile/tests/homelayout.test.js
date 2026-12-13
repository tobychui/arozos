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

test("move keeps every entry and clamps the place", () => {
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 0, 2), [2, 3, 1]);
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 2, -4), [3, 1, 2]);
    assert.deepStrictEqual(L.mobileHomeMove([1, 2, 3], 9, 0), [1, 2, 3]);
});

test("interface modules and input methods cannot be pinned", () => {
    assert.ok(L.mobileHomeIsApp({Name: "Photo", StartDir: "Photo/index.html", Group: "Media"}));
    assert.ok(!L.mobileHomeIsApp({Name: "Desktop", StartDir: "", Group: "Interface Module"}));
    assert.ok(!L.mobileHomeIsApp({Name: "IME", StartDir: "a.html", Group: "IME"}));
});

if (failed > 0){
    process.exit(1);
}
