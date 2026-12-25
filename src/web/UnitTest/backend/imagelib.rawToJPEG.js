/*
    imagelib.rawToJPEG.js
    Getting the picture out of a RAW photo
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("imagelib");
    //The smallest thing that passes for a RAW photo: a TIFF header in front of
    //the preview every camera puts into the file
    var jpeg = filelib.readBinaryFile(t.fixture("photo.jpg"), "hex");
    var raw = t.path("photo.arw");
    filelib.writeBinaryFile(raw, "49492a00080000000000" + jpeg, "hex");

    var out = t.path("photo.out.jpg");
    t.ok("rawToJPEG()", imagelib.rawToJPEG(raw, out));
    t.same("The size of the picture", imagelib.getImageDimension(out), [320, 240]);
    t.throws("A file that is no RAW photo is refused", function () {
        imagelib.rawToJPEG(t.write("text.txt", "x"), out);
    });
});
