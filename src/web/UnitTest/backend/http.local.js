/*
    http.local.js
    Users who are not administrators cannot reach the local network
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    if (userIsAdmin()) {
        t.skip("Administrators may reach the local network");
    }
    t.throws("127.0.0.1 is refused", function () { http.get("http://127.0.0.1/"); }, "PermissionDenied");
    t.throws("A private address is refused", function () { http.get("http://192.168.0.1/"); }, "PermissionDenied");
});
