/*
    ziplib.list.js
    Listing what is in a zip file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ziplib");
    var zip = t.path("list.zip");
    t.ok("createZipFile()", ziplib.createZipFile([t.write("a.txt", "A"), t.write("b.txt", "B")], zip));
    t.ok("isValidZipFile()", ziplib.isValidZipFile(zip));
    t.same("listZipFileDir()", ziplib.listZipFileDir(zip, "").sort(), ["a.txt", "b.txt"]);
    var tree = JSON.parse(ziplib.listZipFileContents(zip));
    t.equal("listZipFileContents() starts at the root", tree.name, "/");
});
