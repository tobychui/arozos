/*
    imagelib.loadThumbString.js
    The thumbnail of a picture as base64 text
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    var thumb = imagelib.loadThumbString(t.fixture("photo.jpg"));
    t.ok("It is a JPEG file", typeof thumb === "string" && thumb.indexOf("/9j/") === 0);
    t.log(thumb.length + " characters");
});
