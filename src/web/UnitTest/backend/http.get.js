/*
    http.get.js
    GET requests, their status code and errors
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    var url = t.server() + "/robots.txt";
    t.equal("getCode()", http.getCode(url), 200);
    var body = http.get(url);
    t.ok("get() returns the body", typeof body === "string" && body.length > 0);
    t.throws("A server that does not answer throws", function () {
        http.get("http://127.0.0.1:1/");
    }, "HTTPError");
    t.log(body.substring(0, 300));
});
