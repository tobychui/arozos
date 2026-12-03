//go:build !(linux && mipsle) && !(windows && arm) && !(windows && 386)

package agi

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
	moderncsqlite "modernc.org/sqlite"
	sqlitelib "modernc.org/sqlite/lib"
)

/*
	AGI SQLite Library

	Provides SQLite database access for AGI scripts via requirelib("sqlite").

	JavaScript API:
	  var db = sqlite.open("user:/.appdata/myapp/data.sqlite");
	  db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, name TEXT)");
	  db.exec("INSERT INTO t (name) VALUES (?)", ["Alice"]);
	  var rows    = db.query("SELECT * FROM t WHERE id > ?", [0]);
	  var row     = db.queryRow("SELECT * FROM t WHERE id = ?", [1]);
	  var tables  = db.tables();
	  var schema  = db.schema("t");
	  db.transaction(function(tx) { tx.exec("INSERT INTO t (name) VALUES (?)", ["Bob"]); });
	  db.close();

	Each call to sqlite.open() returns an object bound to a single connection.
	Connections are closed when db.close() is called, and any still open when the
	script ends are released by a cleanup hook registered through the injection
	payload - so a script that throws cannot leak a connection (and its file lock).

	Databases are opened in WAL mode with a busy timeout so that concurrent ArozOS
	requests touching the same file queue for the lock instead of failing with
	SQLITE_BUSY; see sqliteBuildDSN.
*/

func (g *Gateway) SQLiteLibRegister() {
	err := g.RegisterLib("sqlite", g.injectSQLiteLibFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

func (g *Gateway) injectSQLiteLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh

	var mu sync.Mutex
	var nextHandle int64
	openDBs := make(map[int64]*sql.DB)

	getDB := func(h int64) *sql.DB {
		mu.Lock()
		defer mu.Unlock()
		return openDBs[h]
	}

	// Close every handle this VM left open. A script that throws (or calls exit)
	// before its db.close() would otherwise leak the connection - and with it the
	// SQLite file lock - for the lifetime of the process, eventually making the
	// database permanently busy for everyone else.
	payload.RunCleanup(func() {
		mu.Lock()
		leaked := openDBs
		openDBs = make(map[int64]*sql.DB)
		mu.Unlock()

		for _, db := range leaked {
			if db != nil {
				db.Close()
			}
		}
	})

	// _sqlite_open(vpath) => handle integer, or throws on error
	vm.Set("_sqlite_open", func(call otto.FunctionCall) otto.Value {
		vpath, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameSQLite, err)
		}

		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)

		if !u.CanRead(vpath) {
			panic(g.scriptError(vm, "PermissionDenied", "Path access denied: "+vpath))
		}

		_, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			panic(g.scriptError(vm, "IOError", err.Error()))
		}

		dsn := sqliteBuildDSN(rpath)
		if u.CanWrite(vpath) {
			if err := os.MkdirAll(filepath.Dir(rpath), 0755); err != nil {
				panic(g.scriptError(vm, "IOError", err.Error()))
			}
		} else {
			//The user may only read this drive, so a database that does not
			//exist cannot be created and an existing one stays as it is
			if _, err := os.Stat(rpath); err != nil {
				panic(g.scriptError(vm, "PermissionDenied", "Path access denied: "+vpath))
			}
			dsn = sqliteBuildReadOnlyDSN(rpath)
		}

		db, err := sql.Open("sqlite", dsn)
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}

		// A fresh VM (and therefore a fresh *sql.DB) is created per request, so
		// several ArozOS requests can hold connections to the same file at once.
		// Pin each *sql.DB to a single connection: the Otto VM is single
		// threaded so it never needs more, and it keeps BEGIN/COMMIT issued from
		// JS on one connection instead of being scattered across the pool.
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(1)
		db.SetConnMaxLifetime(0)

		if err := sqlitePing(db, sqliteBusyTimeoutMs*time.Millisecond); err != nil {
			db.Close()
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}

		mu.Lock()
		nextHandle++
		handle := nextHandle
		openDBs[handle] = db
		mu.Unlock()

		val, _ := vm.ToValue(handle)
		return val
	})

	// _sqlite_exec(handle, sql, paramsJSON) => JSON {lastInsertId, rowsAffected}
	vm.Set("_sqlite_exec", func(call otto.FunctionCall) otto.Value {
		handle, err := call.Argument(0).ToInteger()
		if err != nil || handle < 1 {
			panic(g.scriptError(vm, "InvalidHandle", "Invalid database handle"))
		}
		sqlStmt, _ := call.Argument(1).ToString()
		paramsJSON, _ := call.Argument(2).ToString()
		params := sqliteParseParams(paramsJSON)

		db := getDB(int64(handle))
		if db == nil {
			panic(g.scriptError(vm, "InvalidHandle", "Database handle not found or already closed"))
		}

		result, err := db.Exec(sqlStmt, params...)
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}
		lastID, _ := result.LastInsertId()
		affected, _ := result.RowsAffected()

		out, _ := json.Marshal(map[string]interface{}{
			"lastInsertId": lastID,
			"rowsAffected": affected,
		})
		val, _ := vm.ToValue(string(out))
		return val
	})

	// _sqlite_query(handle, sql, paramsJSON) => JSON array of row objects
	vm.Set("_sqlite_query", func(call otto.FunctionCall) otto.Value {
		handle, err := call.Argument(0).ToInteger()
		if err != nil || handle < 1 {
			panic(g.scriptError(vm, "InvalidHandle", "Invalid database handle"))
		}
		sqlStmt, _ := call.Argument(1).ToString()
		paramsJSON, _ := call.Argument(2).ToString()
		params := sqliteParseParams(paramsJSON)

		db := getDB(int64(handle))
		if db == nil {
			panic(g.scriptError(vm, "InvalidHandle", "Database handle not found or already closed"))
		}

		rows, err := db.Query(sqlStmt, params...)
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}
		defer rows.Close()

		cols, err := rows.Columns()
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}

		var results []map[string]interface{}
		for rows.Next() {
			vals := make([]interface{}, len(cols))
			ptrs := make([]interface{}, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				panic(g.scriptError(vm, "SQLiteError", err.Error()))
			}
			row := make(map[string]interface{}, len(cols))
			for i, col := range cols {
				row[col] = sqliteConvertValue(vals[i])
			}
			results = append(results, row)
		}
		if results == nil {
			results = []map[string]interface{}{}
		}

		out, err := json.Marshal(results)
		if err != nil {
			return g.RaiseError(vm, errNameSQLite, err)
		}
		val, _ := vm.ToValue(string(out))
		return val
	})

	// _sqlite_tables(handle) => JSON array of table name strings
	vm.Set("_sqlite_tables", func(call otto.FunctionCall) otto.Value {
		handle, err := call.Argument(0).ToInteger()
		if err != nil || handle < 1 {
			panic(g.scriptError(vm, "InvalidHandle", "Invalid database handle"))
		}
		db := getDB(int64(handle))
		if db == nil {
			panic(g.scriptError(vm, "InvalidHandle", "Database handle not found or already closed"))
		}

		rows, err := db.Query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}
		defer rows.Close()

		var tables []string
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				tables = append(tables, name)
			}
		}
		if tables == nil {
			tables = []string{}
		}
		out, _ := json.Marshal(tables)
		val, _ := vm.ToValue(string(out))
		return val
	})

	// _sqlite_schema(handle, tableName) => JSON array of column info objects
	vm.Set("_sqlite_schema", func(call otto.FunctionCall) otto.Value {
		handle, err := call.Argument(0).ToInteger()
		if err != nil || handle < 1 {
			panic(g.scriptError(vm, "InvalidHandle", "Invalid database handle"))
		}
		tableName, _ := call.Argument(1).ToString()
		db := getDB(int64(handle))
		if db == nil {
			panic(g.scriptError(vm, "InvalidHandle", "Database handle not found or already closed"))
		}

		rows, err := db.Query("PRAGMA table_info(" + sqliteQuoteIdent(tableName) + ")")
		if err != nil {
			panic(g.scriptError(vm, "SQLiteError", err.Error()))
		}
		defer rows.Close()

		type colInfo struct {
			CID       int     `json:"cid"`
			Name      string  `json:"name"`
			Type      string  `json:"type"`
			NotNull   int     `json:"notnull"`
			DfltValue *string `json:"dflt_value"`
			PK        int     `json:"pk"`
		}

		var cols []colInfo
		for rows.Next() {
			var c colInfo
			if err := rows.Scan(&c.CID, &c.Name, &c.Type, &c.NotNull, &c.DfltValue, &c.PK); err == nil {
				cols = append(cols, c)
			}
		}
		if cols == nil {
			cols = []colInfo{}
		}
		out, _ := json.Marshal(cols)
		val, _ := vm.ToValue(string(out))
		return val
	})

	// _sqlite_close(handle) => true
	vm.Set("_sqlite_close", func(call otto.FunctionCall) otto.Value {
		handle, err := call.Argument(0).ToInteger()
		if err != nil {
			panic(g.scriptError(vm, "InvalidHandle", "handle is not a number"))
		}
		mu.Lock()
		db, ok := openDBs[int64(handle)]
		if ok {
			delete(openDBs, int64(handle))
		}
		mu.Unlock()
		if ok && db != nil {
			db.Close()
		}
		return otto.TrueValue()
	})

	// JavaScript wrapper — builds a connection object around a raw handle
	vm.Run(`
var sqlite = {};
sqlite.open = function(path) {
    var handle = _sqlite_open(path);
    if (handle === null || handle === undefined) { return null; }
    var conn = {
        _handle: handle,
        _inTx: false,
        exec: function(sql, params) {
            var r = _sqlite_exec(handle, sql, JSON.stringify(params || []));
            return JSON.parse(r);
        },
        query: function(sql, params) {
            var r = _sqlite_query(handle, sql, JSON.stringify(params || []));
            return JSON.parse(r);
        },
        queryRow: function(sql, params) {
            var rows = JSON.parse(_sqlite_query(handle, sql, JSON.stringify(params || [])));
            return rows.length > 0 ? rows[0] : null;
        },
        tables: function() {
            return JSON.parse(_sqlite_tables(handle));
        },
        schema: function(tableName) {
            return JSON.parse(_sqlite_schema(handle, tableName));
        },
        /*
            transaction(fn) runs fn inside a single write transaction, committing
            when it returns and rolling back if it throws. Batching many writes
            this way turns N implicit transactions (N lock cycles + N fsyncs)
            into one, which is dramatically faster and holds the write lock for
            a far shorter total time.

                db.transaction(function(tx) {
                    for (var i = 0; i < rows.length; i++) {
                        tx.exec("INSERT INTO t (v) VALUES (?)", [rows[i]]);
                    }
                });

            fn receives the same connection object. The return value of fn is
            returned. Transactions cannot be nested.
        */
        transaction: function(fn) {
            if (typeof fn !== "function") {
                throw new Error("sqlite: transaction() requires a function");
            }
            if (conn._inTx) {
                throw new Error("sqlite: nested transactions are not supported");
            }
            _sqlite_exec(handle, "BEGIN IMMEDIATE", "[]");
            conn._inTx = true;
            var result;
            try {
                result = fn(conn);
            } catch (e) {
                conn._inTx = false;
                try {
                    _sqlite_exec(handle, "ROLLBACK", "[]");
                } catch (rollbackErr) {
                    /* the original error is the useful one - keep throwing it */
                }
                throw e;
            }
            conn._inTx = false;
            _sqlite_exec(handle, "COMMIT", "[]");
            return result;
        },
        close: function() {
            return _sqlite_close(handle);
        }
    };
    return conn;
};
`)
}

// sqliteBusyTimeoutMs is how long SQLite waits for a held lock before giving up
// with SQLITE_BUSY. Without it the default is 0 - any contention fails instantly,
// which is fatal here because unrelated ArozOS requests routinely touch the same
// per-user database at the same time (e.g. a background indexer writing while the
// UI reads).
const sqliteBusyTimeoutMs = 5000

// sqliteBusyRetryInterval is the pause between two attempts of sqlitePing
const sqliteBusyRetryInterval = 10 * time.Millisecond

// sqlitePing opens the first connection of db, waiting up to wait for it.
//
// The busy timeout does not cover this one step: switching a new database to
// WAL reports SQLITE_BUSY at once when another connection is doing the same, so
// requests arriving together at a database that does not exist yet would all
// fail but one. A failed Ping discards the connection; the next one starts over.
func sqlitePing(db *sql.DB, wait time.Duration) error {
	deadline := time.Now().Add(wait)
	for {
		err := db.Ping()
		if err == nil || !sqliteIsBusy(err) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(sqliteBusyRetryInterval)
	}
}

// sqliteIsBusy reports whether err is SQLITE_BUSY or one of its extended codes
func sqliteIsBusy(err error) bool {
	var sqliteErr *moderncsqlite.Error
	return errors.As(err, &sqliteErr) && sqliteErr.Code()&0xff == sqlitelib.SQLITE_BUSY
}

// sqliteBuildDSN turns a real file path into a driver DSN carrying the pragmas
// every ArozOS database needs. The modernc.org/sqlite driver treats everything
// after the first '?' as a query string, so a path already containing '?' cannot
// carry pragmas - in that case the bare path is returned and SQLite falls back to
// its defaults rather than failing to open.
func sqliteBuildDSN(rpath string) string {
	if strings.Contains(rpath, "?") {
		return rpath
	}

	pragmas := []string{
		// Wait for locks instead of failing instantly.
		"_pragma=busy_timeout(" + strconv.Itoa(sqliteBusyTimeoutMs) + ")",
		// WAL lets readers run concurrently with a writer, instead of the default
		// rollback journal where a writer locks the whole file. Silently ignored on
		// network filesystems that cannot support it, which degrades to the old
		// behaviour rather than erroring.
		"_pragma=journal_mode(WAL)",
		// Safe to relax with WAL and avoids an fsync per commit.
		"_pragma=synchronous(NORMAL)",
		// Take the write lock up front on BEGIN so busy_timeout can actually wait.
		// Deferred transactions that upgrade mid-flight deadlock instead, and
		// SQLite reports that as an immediate SQLITE_BUSY no timeout can absorb.
		"_txlock=immediate",
	}
	return rpath + "?" + strings.Join(pragmas, "&")
}

// sqliteBuildReadOnlyDSN opens a database that cannot be changed through this
// connection. The driver only hands the query on to SQLite for a file: URI, and
// the write oriented settings of sqliteBuildDSN would fail on such a connection.
func sqliteBuildReadOnlyDSN(rpath string) string {
	uri := url.URL{Path: filepath.ToSlash(rpath)}
	return "file:" + uri.EscapedPath() + "?mode=ro&_pragma=busy_timeout(" + strconv.Itoa(sqliteBusyTimeoutMs) + ")"
}

// sqliteParseParams unmarshals a JSON array of query parameter values.
func sqliteParseParams(paramsJSON string) []interface{} {
	if paramsJSON == "" || paramsJSON == "null" || paramsJSON == "[]" {
		return nil
	}
	var raw []interface{}
	if err := json.Unmarshal([]byte(paramsJSON), &raw); err != nil {
		return nil
	}
	return raw
}

// sqliteConvertValue normalises values scanned from SQLite rows for JSON encoding.
func sqliteConvertValue(v interface{}) interface{} {
	if b, ok := v.([]byte); ok {
		return string(b)
	}
	return v
}

// sqliteQuoteIdent safely double-quotes an SQL identifier.
func sqliteQuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
