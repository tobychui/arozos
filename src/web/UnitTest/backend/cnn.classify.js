/*
    cnn.classify.js
    Telling what is in a picture, with the image recognition server
    @needs cnn
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("cnn");
    try {
        cnn.health();
    } catch (e) {
        t.skip("No image recognition server is set up or it does not answer (" + e.message + ")");
    }
    var answer = cnn.classify(t.fixture("photo.jpg"));
    t.ok("There is an answer", !!answer);
    t.log(answer);
});
