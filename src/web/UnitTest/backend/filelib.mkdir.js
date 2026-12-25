/*
    filelib.mkdir.js
    Making folders, also nested ones
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.path("Hello World/nested/folder");
    t.ok("mkdir()", filelib.mkdir(path));
    t.ok("isDir() for the folder", filelib.isDir(path));
    t.ok("Making it again is no error", filelib.mkdir(path));
    t.equal("isDir() for a file", filelib.isDir(t.write("file.txt", "x")), false);
    t.equal("isDir() for a path that is not there", filelib.isDir(t.path("not_there")), false);
});
