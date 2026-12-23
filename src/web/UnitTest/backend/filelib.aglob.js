/*
    filelib.aglob.js
    Finding files by a pattern, also in subfolders
*/
includes("../lib/unittest.js");

unittest(function (t) {
    filelib.mkdir(t.path("Music/Album/Disc 1"));
    t.write("Music/one.mp3", "1");
    t.write("Music/Album/two.mp3", "2");
    t.write("Music/Album/Disc 1/three.mp3", "3");
    t.write("Music/Album/cover.jpg", "4");

    var here = filelib.aglob(t.path("Music/*.mp3"));
    t.ok("*.mp3 finds the file in the folder", here.indexOf(t.path("Music/one.mp3")) >= 0);
    t.same("*/*.mp3 finds the file one folder down", filelib.aglob(t.path("Music/*/*.mp3")), [t.path("Music/Album/two.mp3")]);
    t.same("**/*.mp3 finds the files in every folder", filelib.aglob(t.path("Music/**/*.mp3")).sort(), [
        t.path("Music/Album/Disc 1/three.mp3"), t.path("Music/Album/two.mp3"), t.path("Music/one.mp3")
    ]);
    t.same("** in the middle", filelib.aglob(t.path("**/Album/**/three.mp3")), [t.path("Music/Album/Disc 1/three.mp3")]);
    t.same("Nothing found is an empty list", filelib.aglob(t.path("Music/**/*.flac")), []);
});
