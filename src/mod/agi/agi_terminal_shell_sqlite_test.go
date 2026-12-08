//go:build !(linux && mipsle) && !(windows && arm) && !(windows && 386)

package agi

import "testing"

func init() {
	terminalShellLibs = append(terminalShellLibs, (*Gateway).injectSQLiteLibFunctions)
}

// sqlite3 (web/Terminal/backend/shell/tools.js) on the real sqlite library.
func TestTerminalShellSQLite(t *testing.T) {
	const create = `sqlite3 t.db "CREATE TABLE p (zname TEXT, age INT); INSERT INTO p VALUES ('bo', 3), ('al', 30)"`
	const sel = `"SELECT zname, age FROM p ORDER BY age"`
	runShellCases(t, []shellCase{
		{name: "list keeps column order", lines: []string{create, `sqlite3 t.db ` + sel}, out: "bo|3\nal|30\n"},
		{name: "csv with header", lines: []string{create, `sqlite3 -header -csv t.db ` + sel}, out: "zname,age\nbo,3\nal,30\n"},
		{name: "json", lines: []string{create, `sqlite3 -json t.db ` + sel}, out: "[{\"zname\":\"bo\",\"age\":3},\n{\"zname\":\"al\",\"age\":30}]\n"},
		{name: "line", lines: []string{create, `sqlite3 -line t.db ` + sel}, out: "zname = bo\n  age = 3\n\nzname = al\n  age = 30\n"},
		{name: "column", lines: []string{create, `sqlite3 -column -header t.db ` + sel}, out: "zname  age\n-----  ---\nbo     3\nal     30\n"},
		{name: "dot commands from stdin", lines: []string{create, `printf '.tables\n.schema p\n.mode csv\nSELECT count(*) AS n FROM p;\n' | sqlite3 t.db`},
			out: "p\nCREATE TABLE p (zname TEXT, age INT);\n2\n"},
		{name: "several arguments", lines: []string{create, `sqlite3 t.db "UPDATE p SET age = age + 1" "SELECT age FROM p ORDER BY age"`}, out: "4\n31\n"},
		{name: "null", lines: []string{`sqlite3 t.db 'SELECT NULL, 1'`}, out: "|1\n"},
		{name: "error", lines: []string{`sqlite3 t.db 'SELECT * FROM nope'`}, err: "no such table", status: 1},
		{name: "redirected script on a terminal", files: map[string]string{"s.sql": "SELECT 6 * 7;\n"},
			setup: termSetup("80", "[]"), lines: []string{`sqlite3 t.db < s.sql`}, out: "42\n"},
		{name: "prompt", setup: termSetup("80", `[".mode csv", "SELECT 1 AS a,", "  2 AS b; -- done", "", "SELECT 'x;y';", ".quit", "SELECT 3;"]`),
			lines: []string{`sqlite3 t.db; echo "$?"`},
			out:   "SQLite prompt on t.db. Enter \".help\" for usage hints, Ctrl+D or \".quit\" to leave.\n1,2\nx;y\n0\n"},
		{name: "prompt keeps going after an error", setup: termSetup("80", `["SELECT * FROM nope;", "SELECT 5;", null]`),
			lines: []string{`sqlite3 t.db | tail -n 1`}, out: "5\n", err: "no such table"},
		{name: "prompt needs a terminal", lines: []string{`sqlite3 t.db`}, err: "needs the terminal", status: 1},
	})
}
