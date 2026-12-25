/*
    ziplib.partial.js
    Taking single files out of a zip file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ziplib");
    var name = UNITTEST_TMP_PREFIX + t.run + ".txt";
    var zip = t.path("partial.zip");
    ziplib.createZipFile([t.write(name, "Take me"), t.write("other.txt", "Leave me")], zip);

    var out = t.path("out");
    filelib.mkdir(out);
    t.ok("extractPartialZip()", ziplib.extractPartialZip(zip, [name], out + "/"));
    t.equal("The chosen file is there", filelib.readFile(out + "/" + name), "Take me");
    t.equal("The other one is not", filelib.fileExists(out + "/other.txt"), false);

    //getFileFromZip puts the file right into tmp:/
    t.cleanup("File tmp:/" + name, function () { return unittestRemoveTree("tmp:/" + name) > 0; });
    var single = ziplib.getFileFromZip(zip, name);
    t.equal("getFileFromZip()", filelib.readFile(single), "Take me");
});
