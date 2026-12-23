package agi

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/share"
	"imuslab.com/arozos/mod/share/shareEntry"
)

// Expired shares stay in the table until the nightly task removes them. For
// scripts they are gone at once, and a new link never is an expired one.
func TestShareLibExpiry(t *testing.T) {
	u, dir := newFsTestUser(t)
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("A"), 0644); err != nil {
		t.Fatal(err)
	}
	db, err := database.NewDatabase(filepath.Join(t.TempDir(), "test.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	table := shareEntry.NewShareEntryTable(db)
	fsh := u.HomeDirectories.Storages[0]
	hash, err := shareEntry.GetPathHash(fsh, "test:/a.txt", u.Username)
	if err != nil {
		t.Fatal(err)
	}
	for id, expireAt := range map[string]int64{"old": time.Now().Unix() - 10, "new": time.Now().Unix() + 3600} {
		so := shareEntry.DefaultShareOption()
		so.UUID, so.PathHash, so.Owner, so.FileVirtualPath, so.ExpireAt = id, hash, u.Username, "test:/a.txt", expireAt
		if err := table.AddShare(so); err != nil {
			t.Fatal(err)
		}
	}

	g := minimalGateway()
	g.Option.ShareManager = share.NewShareManager(share.Options{ShareEntryTable: table})
	vm := otto.New()
	g.injectShareFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})

	cases := []struct {
		script string
		want   string
	}{
		{`share.checkShareExists("old")`, "false"},
		{`share.checkShareExists("new")`, "true"},
		{`share.checkShareExists("none")`, "false"},
		{`share.checkSharePermission("old")`, "null"},
		{`share.checkSharePermission("new")`, "anyone"},
		{`share.getFileShareUUID("test:/a.txt")`, "new"},
		{`share.fileIsShared("test:/a.txt")`, "true"},
		//An expired share can still be removed by hand
		{`share.removeShare("old")`, "true"},
		{`share.removeShare("new")`, "true"},
		{`share.getFileShareUUID("test:/a.txt")`, "null"},
	}
	for _, c := range cases {
		val, err := vm.Run(c.script)
		if err != nil {
			t.Errorf("%s: %v", c.script, err)
			continue
		}
		if got, _ := val.ToString(); got != c.want {
			t.Errorf("%s = %s, want %s", c.script, got, c.want)
		}
	}
}
