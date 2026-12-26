/*
    core.parameters.js
    Form parameters become global variables
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.equal("foo", foo, "Hello");
    t.equal("bar", bar, "World");
});
