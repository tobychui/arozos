/*
    core.includes.js
    includes() runs another script in the same VM
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.ok("includes() returns true", includes("../lib/included.js"));
    t.equal("Functions of the included script can be called", includedGreeting("ArozOS"), "Hello ArozOS");
    t.throws("A script that is not there throws", function () {
        includes("not_there.js");
    }, "AGIError");
});
