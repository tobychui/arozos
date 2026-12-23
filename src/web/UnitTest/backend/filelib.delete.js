/*
    filelib.delete.js
    Deleting a file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.write("delete me.txt", "x");
    t.ok("The file is there", filelib.fileExists(path));
    t.ok("deleteFile()", filelib.deleteFile(path));
    t.equal("The file is gone", filelib.fileExists(path), false);
    t.throws("Deleting it again throws", function () {
        filelib.deleteFile(path);
    });
});
