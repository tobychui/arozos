/*
    core.execd.js
    execd() runs a script in the background with a payload
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var marker = t.path("child.txt");
    execd("../lib/child.js", marker);

    //The child writes the file once this script goes on
    var waited = 0;
    while (!filelib.fileExists(marker) && waited < 5000) {
        delay(50);
        waited += 50;
    }
    t.ok("The child script ran", filelib.fileExists(marker));
    delay(100);
    t.equal("It was detached and got the payload", filelib.readFile(marker), "true " + marker);
    t.log("The child answered after about " + waited + " ms");
    t.throws("A script that is not there throws", function () {
        execd("not_there.js", "");
    }, "AGIError");
});
