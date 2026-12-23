/*
    ziplib.7z.js
    Listing and unpacking a 7z file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ziplib");
    var archive = t.fixture("sample.7z");
    var name = UNITTEST_TMP_PREFIX + "7z.txt";
    t.equal("getCompressFileType()", ziplib.getCompressFileType(archive), "7z");

    var root = ziplib.list7zFileDir(archive, "");
    t.ok("list7zFileDir() lists the file", root.indexOf(name) >= 0);
    t.same("listZipFileDir() lists the same", ziplib.listZipFileDir(archive, "").sort(), root.slice().sort());
    t.equal("list7zFileContents() starts at the root", JSON.parse(ziplib.list7zFileContents(archive)).name, "/");
    t.equal("get7zFileInfo()", JSON.parse(ziplib.get7zFileInfo(archive)).fileCount, 2);

    //getFileFrom7z puts the file right into tmp:/
    t.cleanup("File tmp:/" + name, function () { return unittestRemoveTree("tmp:/" + name) > 0; });
    t.equal("getFileFrom7z()", filelib.readFile(ziplib.getFileFrom7z(archive, name)), "Packed by the Unit Tester\n");

    var out = t.path("out");
    filelib.mkdir(out);
    t.ok("extractPartial7z()", ziplib.extractPartial7z(archive, [name], out + "/"));
    t.ok("The chosen file was unpacked", filelib.fileExists(out + "/" + name));
});
