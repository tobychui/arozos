/*
    filelib.mtime.js
    Reading and setting the time a file was changed
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.write("time.txt", "x");
    var now = Math.floor(new Date().getTime() / 1000);
    t.ok("A new file was changed just now", Math.abs(filelib.mtime(path, true) - now) < 10);
    t.ok("The time as text", /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(filelib.mtime(path)));
    filelib.setMtime(path, 1600000000);
    t.equal("setMtime()", filelib.mtime(path, true), 1600000000);
});
