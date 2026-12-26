/*
    db.reserved.js
    Scripts cannot touch the tables of the system
*/
includes("../lib/unittest.js");

unittest(function (t) {
    //Harmless values on purpose: if the protection ever broke, this test must not
    //change an account. The first call that goes through ends the test
    t.ok("The table of the accounts exists", DBTableExists("auth"));
    t.throws("readDBItem() is refused", function () { readDBItem("auth", "unittest"); }, "AGIError");
    t.throws("listDBTable() is refused", function () { listDBTable("auth"); }, "AGIError");
    t.throws("writeDBItem() is refused", function () { writeDBItem("auth", "unittest", "1"); }, "AGIError");
    t.throws("deleteDBItem() is refused", function () { deleteDBItem("auth", "unittest"); }, "AGIError");
    t.throws("dropDBTable() is refused", function () { dropDBTable("auth"); }, "AGIError");
});
