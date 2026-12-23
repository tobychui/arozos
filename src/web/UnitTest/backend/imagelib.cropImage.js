/*
    imagelib.cropImage.js
    Cutting a part out of a picture
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    var part = t.path("part.jpg");
    t.ok("cropImage()", imagelib.cropImage(t.fixture("photo.jpg"), part, 10, 20, 100, 80));
    t.same("The size of the part", imagelib.getImageDimension(part), [100, 80]);
});
