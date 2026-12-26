/*
    db.readwrite.js
    Writing, reading and deleting an entry
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var table = t.table();
    newDBTableIfNotExists(table);
    t.ok("The table exists", DBTableExists(table));
    t.ok("writeDBItem()", writeDBItem(table, "message", "Hello World"));
    t.equal("readDBItem()", readDBItem(table, "message"), "Hello World");
    t.ok("deleteDBItem()", deleteDBItem(table, "message"));
    t.equal("A deleted entry reads as empty text", readDBItem(table, "message"), "");
    t.ok("dropDBTable()", dropDBTable(table));
    t.equal("The table is gone", DBTableExists(table), false);
});
