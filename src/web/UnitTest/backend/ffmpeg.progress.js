/*
    ffmpeg.progress.js
    The progress file of a conversion
    @needs ffmpeg
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ffmpeg", "ffmpeg is not installed on this server");

    //One red pixel as a BMP file
    var picture = t.path("red.bmp");
    filelib.writeBinaryFile(picture, "424d3a0000000000000036000000" +
        "2800000001000000010000000100180000000000040000000000000000000000" + "0000000000000000" + "0000ff00", "hex");

    var progress = t.path("progress.json");
    t.ok("imageConvert()", ffmpeg.imageConvert(picture, t.path("red.png"), 0, 0, progress));
    var state = JSON.parse(filelib.readFile(progress));
    t.equal("It ends at 100 percent", state.percentage, 100);
    t.equal("It is completed", state.completed, true);
    t.equal("Nothing is left to cancel", ffmpeg.cancel(progress), false);

    t.throws("A drive that does not exist is refused", function () {
        ffmpeg.imageConvert(picture, t.path("no.png"), 0, 0, "nosuchdrive:/progress.json");
    }, "PermissionDenied");
    t.ok("Nothing was converted then", !filelib.fileExists(t.path("no.png")));
});
