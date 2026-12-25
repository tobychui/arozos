/*
    filelib.file.js
    Writing, reading and appending text and binary files
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.write("text.txt", "Hello World!");
    t.equal("readFile()", filelib.readFile(path), "Hello World!");
    filelib.appendFile(path, " Again.");
    t.equal("appendFile()", filelib.readFile(path), "Hello World! Again.");
    t.equal("readRange()", filelib.readRange(path, 6, 5), "World");

    var unicode = t.write("unicode.txt", "\u4f60\u597d \u3053\u3093\u306b\u3061\u306f \uc548\ub155");
    t.equal("Text in other scripts", filelib.readFile(unicode), "\u4f60\u597d \u3053\u3093\u306b\u3061\u306f \uc548\ub155");

    var binary = t.path("binary.bin");
    filelib.writeBinaryFile(binary, "00ff10a5", "hex");
    t.equal("Binary files as hex", filelib.readBinaryFile(binary, "hex"), "00ff10a5");
    t.equal("Binary files as base64", filelib.readBinaryFile(binary, "base64"), "AP8QpQ==");
    t.throws("A file that is not there throws", function () {
        filelib.readFile(t.path("not_there.txt"));
    });
});
