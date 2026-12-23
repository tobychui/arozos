/*
    filelib.copy.js
    Copying and moving files and folders
*/
includes("../lib/unittest.js");

unittest(function (t) {
    filelib.mkdir(t.path("from/sub"));
    t.write("from/a.txt", "A");
    t.write("from/sub/b.txt", "B");

    t.ok("copy() of a folder", filelib.copy(t.path("from"), t.path("copy")));
    t.equal("Everything in it was copied", filelib.readFile(t.path("copy/sub/b.txt")), "B");
    t.ok("rename()", filelib.rename(t.path("copy/a.txt"), t.path("moved.txt")));
    t.equal("The file is at its new place", filelib.readFile(t.path("moved.txt")), "A");
    t.equal("And no longer at the old one", filelib.fileExists(t.path("copy/a.txt")), false);
    t.throws("A file is not overwritten unless asked to", function () {
        filelib.copy(t.path("from/a.txt"), t.path("moved.txt"));
    });
});
