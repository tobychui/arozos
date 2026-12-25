/*
    filelib.md5.js
    MD5 and SHA-256 of a file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var path = t.write("hash.txt", "hello");
    t.equal("md5()", filelib.md5(path), "5d41402abc4b2a76b9719d911017c592");
    t.equal("sha256()", filelib.sha256(path), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});
