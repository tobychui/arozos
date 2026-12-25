/*
    http.request.js
    Requests with their own method, headers and body
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    var origin = t.server();
    var reply = http.request({
        url: origin + "/robots.txt",
        method: "GET",
        headers: { "X-Requested-With": "arozos-unittest" },
        timeout: 30
    });
    t.equal("ok", reply.ok, true);
    t.equal("status", reply.status, 200);
    t.ok("headers", !!reply.headers);
    t.ok("body", reply.body.length > 0);

    var refused = http.request({ url: origin + "/api/ajgi/interface", method: "POST", json: { a: 1 } });
    t.equal("An error status does not throw", refused.status, 401);
    t.equal("ok is false then", refused.ok, false);
});
