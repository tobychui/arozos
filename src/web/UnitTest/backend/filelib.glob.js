/*
    filelib.glob.js
    Finding files by a pattern in one folder
*/
includes("../lib/unittest.js");

unittest(function (t) {
    filelib.mkdir(t.path("Music"));
    t.write("Music/one.mp3", "1");
    t.write("Music/two.mp3", "2");
    t.write("Music/cover.jpg", "3");
    t.same("*.mp3", filelib.glob(t.path("Music/*.mp3")).sort(), [t.path("Music/one.mp3"), t.path("Music/two.mp3")]);
    t.equal("*", filelib.glob(t.path("Music/*")).length, 3);
    t.equal("Nothing found", filelib.glob(t.path("Music/*.flac")).length, 0);
});
