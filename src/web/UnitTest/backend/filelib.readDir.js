/*
    filelib.readDir.js
    Listing a folder with the details of each file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    filelib.mkdir(t.path("folder"));
    t.write("file.txt", "12345");
    var list = filelib.readdir(t.dir);
    t.equal("Two entries", list.length, 2);

    var byName = {};
    list.forEach(function (item) { byName[item.Filename] = item; });
    t.equal("The folder is a folder", byName.folder.IsDir, true);
    t.equal("The size of the file", byName["file.txt"].Filesize, 5);
    t.equal("Its extension", byName["file.txt"].Ext, ".txt");
    t.equal("Its path", byName["file.txt"].Filepath, t.path("file.txt"));
});
