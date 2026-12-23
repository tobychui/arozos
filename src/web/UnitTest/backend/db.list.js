/*
    db.list.js
    listDBTable() returns every entry of a table
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var table = t.table();
    newDBTableIfNotExists(table);
    var entries = {
        One: "Hello World",
        Two: "This is a text message",
        Three: JSON.stringify({ json: true })
    };
    Object.keys(entries).forEach(function (key) {
        writeDBItem(table, key, entries[key]);
    });

    var list = listDBTable(table);
    t.equal("All entries are listed", Object.keys(list).length, 3);
    Object.keys(entries).forEach(function (key) {
        t.equal("Entry " + key, list[key], entries[key]);
    });
});
