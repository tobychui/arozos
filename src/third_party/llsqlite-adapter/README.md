# go-llsqlite/adapter stand-in

An empty, pure Go module with the import path `github.com/go-llsqlite/adapter`,
which `src/go.mod` uses in place of the real one:

```
replace github.com/go-llsqlite/adapter => ./third_party/llsqlite-adapter
```

[anacrolix/torrent](https://github.com/anacrolix/torrent)'s `storage` package
can keep piece completion in SQLite through this adapter and the cgo SQLite
binding behind it, and compiles that code whenever cgo is on. ArozOS never uses
it: the Web Downloader gives every torrent a bolt or in-memory piece completion
of its own (`src/mod/downloader/torrent_client.go`). With this stand-in no C is
compiled, cgo on or off.

Only the names `storage/sqlite-piece-completion.go` refers to exist
(`OpenConn`, `Conn.Close`, `Stmt.ColumnInt`, `sqlitex.Exec`,
`sqlitex.ExecScript`), and opening a database always fails with
`ErrNotBuilt`. Should the library ever ask for its default store anyway, it
logs that and keeps piece completion in memory. When a torrent library upgrade
uses more of the adapter, the cgo build (CI runs one) stops compiling; add the
missing names here.

Written for ArozOS; no code of the real adapter is included.
