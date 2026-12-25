/*
    filelib.filesize.js
    The size of a file in bytes
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.equal("An empty file", filelib.filesize(t.write("empty.txt", "")), 0);
    t.equal("Plain text", filelib.filesize(t.write("text.txt", "12345")), 5);
    t.equal("Bytes are counted, not characters", filelib.filesize(t.write("unicode.txt", "\u4f60\u597d")), 6);
});
