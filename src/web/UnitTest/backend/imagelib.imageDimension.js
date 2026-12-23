/*
    imagelib.imageDimension.js
    The width and height of a picture
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    t.same("The size of the photo", imagelib.getImageDimension(t.fixture("photo.jpg")), [320, 240]);
});
