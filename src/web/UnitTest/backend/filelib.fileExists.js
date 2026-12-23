/*
    filelib.fileExists.js
    Telling whether a file exists
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.equal("A file that is not there", filelib.fileExists(t.path("file.txt")), false);
    t.write("file.txt", "");
    t.equal("An empty file", filelib.fileExists(t.path("file.txt")), true);
    t.equal("A folder", filelib.fileExists(t.dir), true);
});
