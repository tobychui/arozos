/*
    core.vpath.js
    Which drive a path is on, and whether the user may write there
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.write("path.txt", "x");
    t.ok("pathCanWrite() for a folder of the user", pathCanWrite(t.dir));
    t.equal("pathCanWrite() for a drive that is not there", pathCanWrite("not_there:/folder"), false);
    t.equal("filelib.rootName() names the drive", filelib.rootName(path), "tmp");
});
