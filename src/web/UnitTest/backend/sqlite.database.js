/*
    sqlite.database.js
    Tables, queries with parameters, joins, NULL, updates and deletes in an SQLite file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("sqlite", "SQLite is not available on this kind of server");

    var db = sqlite.open(t.path("test.sqlite"));
    var open = true;
    t.cleanup("Database connection", function () {
        //Still open when a check failed. The file cannot be deleted before
        if (open) {
            db.close();
        }
        return false;
    });
    ["exec", "query", "queryRow", "tables", "schema", "close"].forEach(function (method) {
        t.ok("The connection has " + method + "()", typeof db[method] === "function");
    });

    //Create tables
    db.exec(
        "CREATE TABLE users (" +
        "  id    INTEGER PRIMARY KEY AUTOINCREMENT," +
        "  name  TEXT    NOT NULL," +
        "  email TEXT    UNIQUE," +
        "  age   INTEGER" +
        ")"
    );
    db.exec(
        "CREATE TABLE products (" +
        "  id    INTEGER PRIMARY KEY AUTOINCREMENT," +
        "  name  TEXT    NOT NULL," +
        "  price REAL    NOT NULL," +
        "  stock INTEGER DEFAULT 0" +
        ")"
    );
    db.exec(
        "CREATE TABLE orders (" +
        "  id         INTEGER PRIMARY KEY AUTOINCREMENT," +
        "  user_id    INTEGER NOT NULL," +
        "  product_id INTEGER NOT NULL," +
        "  quantity   INTEGER NOT NULL," +
        "  note       TEXT" +
        ")"
    );
    t.ok("CREATE TABLE (users, products, orders)", true);

    //Insert - users
    var r;
    r = db.exec("INSERT INTO users (name, email, age) VALUES (?, ?, ?)", ["Alice Chen",  "alice@example.com", 28]);
    t.equal("INSERT users[1] lastInsertId", r.lastInsertId, 1);
    t.equal("INSERT users[1] rowsAffected", r.rowsAffected, 1);

    db.exec("INSERT INTO users (name, email, age) VALUES (?, ?, ?)", ["Bob Kumar",   "bob@example.com",   35]);
    r = db.exec("INSERT INTO users (name, email, age) VALUES (?, ?, ?)", ["Carol White", "carol@example.com", null]);
    t.equal("INSERT users[3] lastInsertId", r.lastInsertId, 3);

    //Insert - products
    db.exec("INSERT INTO products (name, price, stock) VALUES (?, ?, ?)", ["Widget A", 9.99,   100]);
    db.exec("INSERT INTO products (name, price, stock) VALUES (?, ?, ?)", ["Widget B", 24.99,   50]);
    db.exec("INSERT INTO products (name, price, stock) VALUES (?, ?, ?)", ["Gadget X", 149.99,  12]);

    //Insert - orders
    db.exec("INSERT INTO orders (user_id, product_id, quantity, note) VALUES (?, ?, ?, ?)", [1, 1, 3,    "first order"]);
    db.exec("INSERT INTO orders (user_id, product_id, quantity, note) VALUES (?, ?, ?, ?)", [1, 3, 1,    null]);
    db.exec("INSERT INTO orders (user_id, product_id, quantity, note) VALUES (?, ?, ?, ?)", [2, 2, 5,    "bulk buy"]);
    t.ok("INSERT rows into users, products, orders", true);

    //query() - basic SELECT
    var users = db.query("SELECT * FROM users ORDER BY id");
    t.equal("query() returns 3 users", users.length,    3);
    t.equal("users[0].name", users[0].name,   "Alice Chen");
    t.equal("users[0].email", users[0].email,  "alice@example.com");
    t.equal("users[0].age (integer)", users[0].age,    28);
    t.equal("users[1].name", users[1].name,   "Bob Kumar");

    //NULL handling
    t.ok("NULL age stored as null (not zero/undefined)", users[2].age === null);
    var orders = db.query("SELECT * FROM orders ORDER BY id");
    t.ok("NULL note stored as null", orders[1].note === null);

    //query() - parameterised WHERE
    var young = db.query("SELECT * FROM users WHERE age < ?", [30]);
    t.equal("parameterised WHERE age<30 count", young.length,      1);
    t.equal("parameterised WHERE result name", young[0].name,     "Alice Chen");

    var expensive = db.query("SELECT * FROM products WHERE price > ?", [20]);
    t.equal("parameterised WHERE price>20", expensive.length,  2);

    //queryRow()
    var alice = db.queryRow("SELECT * FROM users WHERE email = ?", ["alice@example.com"]);
    t.ok("queryRow returns object", alice !== null);
    t.equal("queryRow field value", alice.email, "alice@example.com");

    var miss = db.queryRow("SELECT * FROM users WHERE id = ?", [999]);
    t.ok("queryRow no-match returns null", miss === null);

    //Aggregate queries
    var cnt = db.queryRow("SELECT COUNT(*) AS cnt FROM products");
    t.equal("COUNT(*) products", parseInt(cnt.cnt), 3);

    var total = db.queryRow("SELECT SUM(stock) AS s FROM products");
    t.equal("SUM(stock)", parseInt(total.s), 162);   // 100+50+12

    //JOIN query
    var detail = db.query(
        "SELECT o.id, u.name AS buyer, p.name AS item, o.quantity, p.price " +
        "FROM orders o " +
        "JOIN users u ON u.id = o.user_id " +
        "JOIN products p ON p.id = o.product_id " +
        "ORDER BY o.id"
    );
    t.equal("JOIN returns 3 rows", detail.length,         3);
    t.equal("JOIN first row buyer", detail[0].buyer,       "Alice Chen");
    t.equal("JOIN first row item", detail[0].item,        "Widget A");
    t.equal("JOIN first row quantity", detail[0].quantity,    3);
    t.equal("JOIN third row buyer", detail[2].buyer,       "Bob Kumar");

    //tables()
    var tbls = db.tables();
    t.equal("tables() count", tbls.length,           3);
    t.ok("tables() has users", tbls.indexOf("users")    >= 0);
    t.ok("tables() has products", tbls.indexOf("products") >= 0);
    t.ok("tables() has orders", tbls.indexOf("orders")   >= 0);

    //schema()
    var sch = db.schema("users");
    t.equal("schema() 4 columns", sch.length,   4);
    t.equal("schema col[0] name", sch[0].name,  "id");
    t.equal("schema col[0] pk", sch[0].pk,    1);
    t.equal("schema col[1] name", sch[1].name,  "name");
    t.equal("schema col[1] notnull", sch[1].notnull, 1);
    t.equal("schema col[3] name", sch[3].name,  "age");
    t.equal("schema col[3] notnull (nullable)", sch[3].notnull, 0);

    //UPDATE
    var upd = db.exec("UPDATE users SET age = ? WHERE name = ?", [29, "Alice Chen"]);
    t.equal("UPDATE rowsAffected", upd.rowsAffected, 1);

    var check = db.queryRow("SELECT age FROM users WHERE name = ?", ["Alice Chen"]);
    t.equal("UPDATE value persisted", check.age, 29);

    // UPDATE no-match returns 0 rows affected
    var noUpd = db.exec("UPDATE users SET age = 0 WHERE id = ?", [999]);
    t.equal("UPDATE no-match rowsAffected=0", noUpd.rowsAffected, 0);

    //DELETE
    var del = db.exec("DELETE FROM orders WHERE quantity = ?", [5]);
    t.equal("DELETE rowsAffected", del.rowsAffected,  1);

    var remaining = db.queryRow("SELECT COUNT(*) AS cnt FROM orders");
    t.equal("DELETE reduces row count", parseInt(remaining.cnt), 2);

    //exec() result shape
    var ins = db.exec("INSERT INTO products (name, price, stock) VALUES (?, ?, ?)", ["New Item", 1.00, 5]);
    t.ok("exec() has lastInsertId key", typeof ins.lastInsertId !== "undefined");
    t.ok("exec() has rowsAffected key", typeof ins.rowsAffected !== "undefined");
    t.equal("exec() rowsAffected for INSERT", ins.rowsAffected, 1);

    //close()
    t.ok("close() returns true", db.close() === true);
    open = false;
});
