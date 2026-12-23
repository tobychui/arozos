/*
    http.download.js
    Downloading a file into a folder
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    var url = t.server() + "/robots.txt";
    t.ok("download()", http.download(url, t.dir, "saved.txt"));
    t.equal("The file holds the body of the page", filelib.readFile(t.path("saved.txt")), http.get(url));
    t.throws("A folder that is not there throws", function () {
        http.download(url, t.path("not_there"), "saved.txt");
    }, "HTTPError");
});
