/*
    db.missing.js
    Reading a table that does not exist answers false
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var table = t.table();
    t.equal("DBTableExists()", DBTableExists(table), false);
    t.equal("readDBItem()", readDBItem(table, "dummy"), false);
    t.equal("listDBTable()", listDBTable(table), false);
    t.throws("writeDBItem() throws", function () {
        writeDBItem(table, "dummy", "1");
    }, "AGIError");
});
