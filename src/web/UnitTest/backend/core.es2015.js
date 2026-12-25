/*
    core.es2015.js
    The ES2015+ built-ins every script gets
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var map = new Map([["a", 1]]);
    map.set("b", 2);
    t.equal("Map", map.get("b"), 2);
    t.equal("Set drops duplicates", new Set([1, 1, 2]).size, 2);
    t.same("Array.from()", Array.from("abc"), ["a", "b", "c"]);
    t.same("Object.assign()", Object.assign({ a: 1 }, { b: 2 }), { a: 1, b: 2 });
    t.equal("padStart()", "7".padStart(3, "0"), "007");
    t.equal("Text is counted in UTF-16 units", "\u4e2d\u6587".length, 2);
});
