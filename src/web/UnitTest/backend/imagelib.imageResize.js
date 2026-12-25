/*
    imagelib.imageResize.js
    Resizing a picture
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    var small = t.path("small.jpg");
    t.ok("resizeImage()", imagelib.resizeImage(t.fixture("photo.jpg"), small, 160, 0));
    t.same("The height follows the width", imagelib.getImageDimension(small), [160, 120]);
});
