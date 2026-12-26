/*
    appdata.readFile.js
    Reads a file of a WebApp, and nothing outside the web root
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("appdata");
    t.ok("The text of a file", appdata.readFile("UnitTest/appdata.txt").indexOf("Hello World!") === 0);
    t.throws("A file that is not there throws", function () {
        appdata.readFile("UnitTest/not_there.txt");
    }, "AppdataError");
    t.throws("A path out of the web root is refused", function () {
        appdata.readFile("../system/ao.db");
    }, "AppdataError");
});
