/*
    core.console.js
    console.log() takes any value and the script goes on
*/
includes("../lib/unittest.js");

unittest(function (t) {
    console.log("Hello World!", 1, null, undefined, { a: 1 }, [1, 2]);
    t.equal("console.log() returns nothing", console.log("Hello World!"), undefined);
});
