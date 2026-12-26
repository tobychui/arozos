package manager

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/manager/peer"
)

// vaultPair makes a server keeping a vault and another one paired with it,
// returning both and the id of the vault as the second one's remote.
func vaultPair(t *testing.T) (vault, sender *env, remoteID string) {
	t.Helper()
	vault = newEnv(t)
	mux := http.NewServeMux()
	mux.Handle(peer.BasePath+"/", vault.m.VaultHandler())
	web := httptest.NewServer(mux)
	t.Cleanup(web.Close)
	if _, err := vault.m.SetVault(VaultSettings{Enabled: true, Name: "Office vault", Owner: "admin", Folder: "vault:/Kept", URL: web.URL}); err != nil {
		t.Fatalf("SetVault: %v", err)
	}
	inv, _, err := vault.m.VaultInvite(-1, time.Hour)
	if err != nil {
		t.Fatalf("VaultInvite: %v", err)
	}
	sender = versionedEnv(t)
	rv, test := sender.m.PairVault(context.Background(), Remote{Owner: "alice"}, inv, "")
	if !test.OK {
		t.Fatalf("PairVault: %s", test.Error)
	}
	if rv.Kind != KindVault || rv.Name != "Office vault" || rv.KeepsTimes {
		t.Errorf("paired remote = %+v", rv)
	}
	return vault, sender, rv.ID
}

func TestVaultBackup(t *testing.T) {
	ctx := context.Background()
	vault, e, rid := vaultPair(t)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a", "trip/b.jpg": "photo b"})
	v := e.add(e.versionedJob("Photos", "user:/Photos", RemotePrefix+rid+"/Photos", true))
	if rec := e.runNow(v.ID); rec.Status != "ok" {
		t.Fatalf("backup to the vault: %s %s", rec.Status, rec.Error)
	}
	if n := len(e.snapshots(v.ID)); n != 1 {
		t.Errorf("%d snapshots, want 1", n)
	}
	vv := vault.m.Vault()
	if len(vv.Peers) != 1 || vv.Peers[0].Used == 0 || vv.Peers[0].Name != "test" {
		t.Fatalf("vault peers = %+v", vv.Peers)
	}
	pid := vv.Peers[0].ID
	kept := filepath.Join(vault.host.path("vault", "Kept"), pid, "Photos", ".arozbackup")
	if _, err := os.Stat(kept); err != nil {
		t.Errorf("the backup is not in the peer's folder of the vault: %v", err)
	}
	// The vault holds only encrypted data.
	filepath.Walk(filepath.Join(vault.host.path("vault", "Kept"), pid), func(p string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() {
			b, _ := os.ReadFile(p)
			if strings.Contains(string(b), "photo a") {
				t.Errorf("%s holds the file in the clear", p)
			}
		}
		return nil
	})
	// A check reads it all back through the vault.
	if err := e.m.VerifyNow(v.ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if rec := e.lastRun(v.ID); rec.Status != "verified" {
		t.Errorf("check through the vault: %s %s", rec.Status, rec.Error)
	}

	// Out of space: the vault refuses, the run fails and says so.
	if err := vault.m.SetVaultPeer(pid, "Office", 10); err != nil {
		t.Fatal(err)
	}
	e.host.writeFiles(t, "user:/Photos", map[string]string{"c.jpg": strings.Repeat("new photo ", 500)})
	if rec := e.runNow(v.ID); rec.Status == "ok" || !strings.Contains(rec.Error, "no room") {
		t.Errorf("run over the vault's quota: %s %q", rec.Status, rec.Error)
	}

	// Unpaired: requests are refused, and the data can go too.
	if err := vault.m.RevokeVaultPeer(pid, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(vault.host.path("vault", "Kept"), pid)); !os.IsNotExist(err) {
		t.Errorf("the peer's folder is still there: %v", err)
	}
	if rec := e.runNow(v.ID); rec.Status == "ok" || !strings.Contains(rec.Error, "pair it again") {
		t.Errorf("run after unpairing: %s %q", rec.Status, rec.Error)
	}
	if _, err := e.m.VaultSpace(ctx, "alice", rid); err == nil {
		t.Error("an unpaired server still reaches the vault")
	}
}

func TestVaultRules(t *testing.T) {
	ctx := context.Background()
	vault, e, rid := vaultPair(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})

	// Only encrypted versioned backups go to a vault.
	if _, err := e.m.Add(ctx, e.versionedJob("Plain", "user:/Docs", RemotePrefix+rid+"/Plain", false)); err == nil || !strings.Contains(err.Error(), "encrypted") {
		t.Errorf("unencrypted backup to a vault: %v", err)
	}
	if _, err := e.m.Add(ctx, e.job("Mirror", "user:/Docs", RemotePrefix+rid+"/Mirror")); err == nil {
		t.Error("a mirror backup to a vault was accepted")
	}

	// The vault's own server cannot back up into the vault's folder.
	vault.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	if _, err := vault.m.Add(ctx, vault.job("Into vault", "user:/Docs", "vault:/Kept/mine")); err == nil || !strings.Contains(err.Error(), "vault") {
		t.Errorf("backup into the vault's folder: %v", err)
	}
	// Nor move the vault onto a backup.
	vault.add(vault.job("Docs", "user:/Docs", "usb:/Docs"))
	if _, err := vault.m.SetVault(VaultSettings{Enabled: true, Name: "V", Owner: "admin", Folder: "usb:/Docs/inner"}); err == nil {
		t.Error("the vault moved inside a backup")
	}

	// Invites work once, and a server pairs with a vault once.
	inv, _, err := vault.m.VaultInvite(0, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, test := e.m.PairVault(ctx, Remote{Owner: "alice"}, inv, ""); test.OK || !strings.Contains(test.Error, "already") {
		t.Errorf("second pairing with one vault: %+v", test)
	}
	other := versionedEnv(t)
	if _, test := other.m.PairVault(ctx, Remote{Owner: "bob"}, inv, ""); !test.OK {
		t.Fatalf("pairing a second server: %s", test.Error)
	}
	third := versionedEnv(t)
	if _, test := third.m.PairVault(ctx, Remote{Owner: "carol"}, inv, ""); test.OK {
		t.Error("an invite was used twice")
	}
	// An invite expires by the vault's clock.
	late, _, err := vault.m.VaultInvite(0, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	vault.clk.add(2 * time.Hour)
	if _, test := third.m.PairVault(ctx, Remote{Owner: "carol"}, late, ""); test.OK || !strings.Contains(test.Error, "expired") {
		t.Errorf("expired invite: %+v", test)
	}
	if _, test := third.m.PairVault(ctx, Remote{Owner: "carol"}, "not an invite", ""); test.OK {
		t.Error("garbage was taken for an invite")
	}

	// Switched off, the vault refuses everyone.
	if _, err := vault.m.SetVault(VaultSettings{Enabled: false, Name: "Office vault"}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.m.VaultSpace(ctx, "alice", rid); err == nil || !strings.Contains(err.Error(), "no longer keeps") {
		t.Errorf("vault switched off: %v", err)
	}
	if _, _, err := vault.m.VaultInvite(0, time.Hour); err == nil {
		t.Error("an invite from a vault that is off")
	}
	// Its settings stay for turning it on again.
	if vv := vault.m.Vault(); vv.Folder != "vault:/Kept" || vv.Enabled {
		t.Errorf("vault after switching off: %+v", vv.VaultSettings)
	}
	// An edit of the remote keeps the pairing.
	rv, _ := e.m.Remote(rid, "alice")
	rv.Remote.Name = "Renamed"
	rv.Remote.Vault = nil
	if got, err := e.m.UpdateRemote(ctx, "alice", rv.Remote, nil); err != nil || got.Vault == nil || got.Vault.Peer == "" || got.Name != "Renamed" {
		t.Errorf("edit of a vault remote: %+v, %v", got, err)
	}
}

func TestVaultSurvivesRestart(t *testing.T) {
	vault, e, rid := vaultPair(t)
	dir := vault.m.opts.DataDir
	before := vault.m.Vault()
	vault.m.Close()
	m, err := New(Options{DataDir: dir, Host: vault.host, HostName: "test", CacheDir: t.TempDir(), Clock: vault.clk.now, Tick: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	after := m.Vault()
	if after.ID != before.ID || len(after.Peers) != 1 || after.Key != before.Key {
		t.Errorf("vault after a restart: %+v, before %+v", after, before)
	}
	_ = e
	_ = rid
}
