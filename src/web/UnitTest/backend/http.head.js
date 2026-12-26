/*
    http.head.js
    The headers of a reply
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    var url = t.server() + "/robots.txt";
    var headers = JSON.parse(http.head(url));
    t.ok("All headers", !!headers["Content-Type"]);
    t.ok("One header", JSON.parse(http.head(url, "Content-Type")).indexOf("text/plain") === 0);
    t.log(headers);
});
