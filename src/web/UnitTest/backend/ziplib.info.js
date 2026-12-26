/*
    ziplib.info.js
    The details of a zip file, and adding a file to it
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ziplib");
    var zip = t.path("info.zip");
    ziplib.createZipFile([t.write("first.txt", "First file")], zip);
    t.equal("One file", JSON.parse(ziplib.getZipFileInfo(zip)).fileCount, 1);
    t.ok("addFileToZip()", ziplib.addFileToZip(zip, t.write("second.txt", "Second file")));
    var info = JSON.parse(ziplib.getZipFileInfo(zip));
    t.equal("Two files", info.fileCount, 2);
    t.log(info);
});
