package downloader

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	utp "github.com/anacrolix/go-utp"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
)

/*
	A seeder client and the manager's client exchange a torrent over
	localhost, with DHT, trackers and port forwarding off.
*/

type swarm struct {
	data   []byte //The .torrent file
	mi     *metainfo.MetaInfo
	files  map[string][]byte //Path inside the torrent → contents
	seeder *torrent.Client
}

func quietConfig(dataDir string) *torrent.ClientConfig {
	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = dataDir
	cfg.ListenPort = 0
	cfg.ListenHost = func(string) string { return "127.0.0.1" }
	cfg.NoDHT = true
	cfg.DisableTrackers = true
	cfg.DisablePEX = true
	cfg.DisableIPv6 = true
	cfg.DisableUTP = true
	cfg.NoDefaultPortForwarding = true
	cfg.DisableAcceptRateLimiting = true
	cfg.Slogger = quietLogger()
	return cfg
}

// newSwarm writes a folder "pack" with two files whose sizes are whole
// pieces, builds its torrent and seeds it.
func newSwarm(t *testing.T) *swarm {
	t.Helper()
	return newSwarmWith(t, nil)
}

// newSwarmWith is newSwarm with tweak applied to the seeder's config.
func newSwarmWith(t *testing.T, tweak func(*torrent.ClientConfig)) *swarm {
	t.Helper()
	seedDir := t.TempDir()
	files := map[string][]byte{
		"a.bin":     randomBytes(t, 96<<10),
		"sub/b.bin": randomBytes(t, 48<<10),
	}
	for name, content := range files {
		p := filepath.Join(seedDir, "pack", filepath.FromSlash(name))
		os.MkdirAll(filepath.Dir(p), 0755)
		if err := os.WriteFile(p, content, 0644); err != nil {
			t.Fatal(err)
		}
	}
	info := metainfo.Info{PieceLength: 16 << 10}
	if err := info.BuildFromFilePath(filepath.Join(seedDir, "pack")); err != nil {
		t.Fatalf("build torrent: %v", err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := &metainfo.MetaInfo{InfoBytes: infoBytes}
	var buf bytes.Buffer
	if err := mi.Write(&buf); err != nil {
		t.Fatal(err)
	}

	cfg := quietConfig(seedDir)
	cfg.Seed = true
	if tweak != nil {
		tweak(cfg)
	}
	seeder, err := torrent.NewClient(cfg)
	if err != nil {
		t.Fatalf("seeder: %v", err)
	}
	t.Cleanup(func() { seeder.Close() })
	tor, err := seeder.AddTorrent(mi)
	if err != nil {
		t.Fatal(err)
	}
	if err := tor.VerifyData(); err != nil {
		t.Fatal(err)
	}
	<-tor.GotInfo()
	if tor.BytesMissing() != 0 {
		t.Fatalf("the seeder is missing %d bytes", tor.BytesMissing())
	}
	return &swarm{data: buf.Bytes(), mi: mi, files: files, seeder: seeder}
}

// connect makes the manager's client find the seeder.
func (s *swarm) connect(m *Manager) {
	s.connectWith(m, nil)
}

// connectWith is connect with tweak applied to the manager's client config.
func (s *swarm) connectWith(m *Manager, tweak func(*torrent.ClientConfig)) {
	m.btHooks.config = func(cfg *torrent.ClientConfig) {
		dataDir, storage := cfg.DataDir, cfg.DefaultStorage
		*cfg = *quietConfig(dataDir)
		cfg.DefaultStorage = storage
		cfg.DownloadRateLimiter = m.down
		cfg.UploadRateLimiter = m.up
		cfg.Seed = true
		if tweak != nil {
			tweak(cfg)
		}
	}
	m.btHooks.added = func(tor *torrent.Torrent) {
		tor.AddClientPeer(s.seeder)
	}
}

func (s *swarm) magnet() string {
	info, _ := s.mi.UnmarshalInfo()
	h := s.mi.HashInfoBytes()
	return s.mi.Magnet(&h, &info).String()
}

// setNoSeed turns seeding off (or on) for user.
func setNoSeed(t *testing.T, m *Manager, user string, off bool) {
	t.Helper()
	us := m.UserSettings(user)
	us.NoSeed = off
	if _, err := m.SetUserSettings(user, us); err != nil {
		t.Fatal(err)
	}
}

func TestTorrentFromFile(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	dataDir := t.TempDir()
	m := newTestManager(t, host, dataDir)
	s.connect(m)
	setNoSeed(t, m, "alice", true)

	task, err := m.Add("alice", AddRequest{Torrent: s.data})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if task.Kind != KindTorrent || task.Name != "pack" || task.Size != int64(144<<10) {
		t.Fatalf("unexpected task %+v", task)
	}
	if task.Torrent == nil || len(task.Torrent.Files) != 2 {
		t.Fatalf("torrent files not listed: %+v", task.Torrent)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("torrent failed: %s", v.Error)
	}
	dir := downloadDir(host, "alice")
	for name, content := range s.files {
		assertFile(t, filepath.Join(dir, "pack", filepath.FromSlash(name)), content)
		if fileSize(filepath.Join(dir, "pack", filepath.FromSlash(name))+".part") >= 0 {
			t.Errorf("%s.part is still there", name)
		}
	}
	host.mu.Lock()
	adopted := strings.Join(host.adopted, ",")
	host.mu.Unlock()
	if !strings.Contains(adopted, "pack/a.bin") || !strings.Contains(adopted, "pack/sub/b.bin") {
		t.Errorf("files not counted to the quota: %s", adopted)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "torrent", task.ID, metaFileName)); err != nil {
		t.Errorf("the .torrent file was not kept: %v", err)
	}

	if _, err := m.Add("alice", AddRequest{Torrent: s.data}); err != nil {
		t.Errorf("a finished torrent could not be added again: %v", err)
	}
	if _, err := m.Add("bob", AddRequest{Torrent: s.data}); err == nil || !strings.Contains(err.Error(), "already") {
		t.Errorf("the same torrent twice: %v", err)
	}
}

// Every build, cgo on or off, uses the pure Go uTP: go.mod replaces libutp
// with a stand-in that makes no sockets (third_party/go-libutp).
func TestTorrentOverPureGoUTP(t *testing.T) {
	if utp.Default != utp.PureGo {
		t.Fatalf("uTP implementation is %v, want %v", utp.Default, utp.PureGo)
	}
	utpOnly := func(cfg *torrent.ClientConfig) {
		cfg.DisableUTP = false
		cfg.DisableTCP = true
	}
	s := newSwarmWith(t, utpOnly)
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	s.connectWith(m, utpOnly)
	setNoSeed(t, m, "alice", true)

	task, err := m.Add("alice", AddRequest{Torrent: s.data})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("torrent over uTP failed: %s", v.Error)
	}
	dir := downloadDir(host, "alice")
	for name, content := range s.files {
		assertFile(t, filepath.Join(dir, "pack", filepath.FromSlash(name)), content)
	}
}

func TestTorrentFileSelection(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	s.connect(m)
	setNoSeed(t, m, "alice", true)

	probe, err := probeTorrentData(s.data)
	if err != nil {
		t.Fatal(err)
	}
	pick := -1
	for i, f := range probe.Files {
		if f.Path == "sub/b.bin" {
			pick = i
		}
	}
	if pick < 0 {
		t.Fatalf("sub/b.bin not in %+v", probe.Files)
	}
	task, err := m.Add("alice", AddRequest{Torrent: s.data, Files: []int{pick}})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if task.Size != int64(48<<10) {
		t.Fatalf("size %d, want only the chosen file", task.Size)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("torrent failed: %s", v.Error)
	}
	dir := filepath.Join(downloadDir(host, "alice"), "pack")
	assertFile(t, filepath.Join(dir, "sub", "b.bin"), s.files["sub/b.bin"])
	if got, err := os.ReadFile(filepath.Join(dir, "a.bin")); err == nil && bytes.Equal(got, s.files["a.bin"]) {
		t.Errorf("a.bin was downloaded although it was not chosen")
	}
	if _, err := m.Add("alice", AddRequest{Torrent: s.data, Files: []int{99}}); err == nil {
		t.Errorf("a file number outside the torrent was accepted")
	}
}

func TestTorrentMagnetAndSeeding(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	s.connect(m)

	task, err := m.Add("alice", AddRequest{URL: s.magnet()})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if task.Kind != KindTorrent || task.Torrent == nil || task.Torrent.InfoHash != s.mi.HashInfoBytes().HexString() {
		t.Fatalf("unexpected task %+v", task)
	}
	//The default seed ratio keeps it seeding once complete
	v := waitState(t, m, "alice", task.ID, StateSeeding, StateCompleted, StateFailed)
	if v.State != StateSeeding {
		t.Fatalf("state %s error %q, want seeding", v.State, v.Error)
	}
	for name, content := range s.files {
		assertFile(t, filepath.Join(downloadDir(host, "alice"), "pack", filepath.FromSlash(name)), content)
	}
	notes := host.notifications()
	if len(notes) != 1 || !strings.Contains(notes[0], "Download finished") {
		t.Errorf("notifications = %v", notes)
	}
	if err := m.StopSeeding("alice", task.ID); err != nil {
		t.Fatal(err)
	}
	waitState(t, m, "alice", task.ID, StateCompleted)
	if len(host.notifications()) != 1 {
		t.Errorf("notified twice: %v", host.notifications())
	}
}

func TestUserSettingsSeeds(t *testing.T) {
	tests := []struct {
		ratio  float64
		noSeed bool
		want   bool
	}{
		{1, false, true},
		{1, true, false},
		{MinSeedRatio, false, true},
		{MinSeedRatio, true, false},
	}
	for _, tc := range tests {
		us := UserSettings{SeedRatio: tc.ratio, NoSeed: tc.noSeed}
		if got := us.Seeds(); got != tc.want {
			t.Errorf("ratio %v noSeed %v: Seeds() = %v, want %v", tc.ratio, tc.noSeed, got, tc.want)
		}
	}
}

// With seeding turned off a finished torrent completes at once, and turning
// it off stops a torrent that is seeding.
func TestTorrentNoSeed(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	s.connect(m)
	setNoSeed(t, m, "alice", true)
	task, err := m.Add("alice", AddRequest{URL: s.magnet()})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	v := waitState(t, m, "alice", task.ID, StateSeeding, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("state %s error %q, want completed", v.State, v.Error)
	}
	for name, content := range s.files {
		assertFile(t, filepath.Join(downloadDir(host, "alice"), "pack", filepath.FromSlash(name)), content)
	}
	if v.Torrent == nil || v.Torrent.SeedRatio != 0 {
		t.Errorf("a torrent that does not seed shows a seed ratio: %+v", v.Torrent)
	}
	if err := m.Remove("alice", task.ID, false); err != nil {
		t.Fatal(err)
	}

	//Seeding, then turned off
	setNoSeed(t, m, "alice", false)
	task, err = m.Add("alice", AddRequest{URL: s.magnet(), Folder: "user:/Download/again/"})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if v := waitState(t, m, "alice", task.ID, StateSeeding, StateCompleted, StateFailed); v.State != StateSeeding {
		t.Fatalf("state %s error %q, want seeding", v.State, v.Error)
	}
	setNoSeed(t, m, "alice", true)
	waitState(t, m, "alice", task.ID, StateCompleted)
}

func TestTorrentToNetworkDrive(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	host.network = true
	dataDir := t.TempDir()
	m := newTestManager(t, host, dataDir)
	s.connect(m)
	setNoSeed(t, m, "alice", true)

	task, err := m.Add("alice", AddRequest{Torrent: s.data})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("torrent failed: %s", v.Error)
	}
	for name, content := range s.files {
		assertFile(t, filepath.Join(downloadDir(host, "alice"), "pack", filepath.FromSlash(name)), content)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "staging", task.ID)); !os.IsNotExist(err) {
		t.Errorf("the staging folder was not cleaned up: %v", err)
	}
}

func TestTorrentRemoveDeletesFiles(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	dataDir := t.TempDir()
	m := newTestManager(t, host, dataDir)
	s.connect(m)
	setNoSeed(t, m, "alice", true)

	task, err := m.Add("alice", AddRequest{Torrent: s.data})
	if err != nil {
		t.Fatal(err)
	}
	waitState(t, m, "alice", task.ID, StateCompleted)
	if err := m.Remove("alice", task.ID, true); err != nil {
		t.Fatal(err)
	}
	waitGone(t, filepath.Join(downloadDir(host, "alice"), "pack"), "the torrent's folder")
	waitGone(t, filepath.Join(dataDir, "torrent", task.ID), "the torrent's state")
}

func TestProbeTorrent(t *testing.T) {
	s := newSwarm(t)
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	res, err := m.Probe(context.Background(), "alice", AddRequest{Torrent: s.data})
	if err != nil {
		t.Fatal(err)
	}
	if res.Kind != KindTorrent || res.Name != "pack" || res.Size != int64(144<<10) || len(res.Files) != 2 {
		t.Fatalf("probe = %+v", res)
	}
	res, err = m.Probe(context.Background(), "alice", AddRequest{URL: s.magnet()})
	if err != nil {
		t.Fatal(err)
	}
	if res.InfoHash != s.mi.HashInfoBytes().HexString() || res.Name != "pack" {
		t.Fatalf("magnet probe = %+v", res)
	}
}
