/*
    core.removed.js
    Functions removed in AGI 3.0 run nothing and give no real paths away
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.throws("requirepkg() throws", function () {
        requirepkg("ffmpeg", false);
    }, "AGIError");
    t.throws("execpkg() throws", function () {
        execpkg("ffmpeg", "-version");
    }, "AGIError");
    t.equal("decodeVirtualPath() answers false", decodeVirtualPath(t.dir), false);
    t.equal("decodeAbsoluteVirtualPath() answers false", decodeAbsoluteVirtualPath(t.dir), false);
    t.equal("encodeRealPath() answers false", encodeRealPath("/"), false);
});
