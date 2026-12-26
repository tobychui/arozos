/*
    appdata.listDir.js
    Lists a folder of a WebApp
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("appdata");
    var files = JSON.parse(appdata.listDir("UnitTest/backend/"));
    t.ok("This script is in the list", files.indexOf("UnitTest/backend/appdata.listDir.js") >= 0);
    t.throws("A folder that is not there throws", function () {
        appdata.listDir("UnitTest/not_there/");
    }, "AppdataError");
    t.log(files.length + " files");
});
