/*
    imagelib.exif.js
    Reading the camera data of a photo
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    var photo = t.fixture("photo.jpg");
    t.ok("hasExif() of a photo", imagelib.hasExif(photo));
    var data = imagelib.getExif(photo);
    t.ok("The camera is in it", JSON.stringify(data).indexOf("Unit Tester") >= 0);
    imagelib.resizeImage(photo, t.path("plain.jpg"), 40, 0);
    t.equal("hasExif() of a picture without it", imagelib.hasExif(t.path("plain.jpg")), false);
});
