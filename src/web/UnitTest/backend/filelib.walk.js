/*
    filelib.walk.js
    Listing a folder with everything below it
*/
includes("../lib/unittest.js");

unittest(function (t) {
    filelib.mkdir(t.path("a/b"));
    t.write("one.txt", "1");
    t.write("a/two.txt", "2");
    t.write("a/b/three.txt", "3");

    var files = filelib.walk(t.dir, "file");
    t.equal("Files only", files.length, 3);
    t.ok("The deepest file is among them", files.indexOf(t.path("a/b/three.txt")) >= 0);
    var folders = filelib.walk(t.dir, "folder");
    t.ok("Folders only", folders.indexOf(t.path("a/b")) >= 0 && folders.indexOf(t.path("one.txt")) < 0);
});
