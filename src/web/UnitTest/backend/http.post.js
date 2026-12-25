/*
    http.post.js
    POST requests as JSON text and as a form
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("http");
    //Without a login token this address answers 401, which is a reply like any other
    var url = t.server() + "/api/ajgi/interface";
    t.ok("post() returns the body of the reply", http.post(url, JSON.stringify({ a: 1 })).indexOf("401") === 0);
    var form = http.postForm(url, { token: "not a token" });
    t.equal("postForm() reaches the server", form.status, 401);
    t.ok("The form was read", form.body.indexOf("Invalid") >= 0);
});
