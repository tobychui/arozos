package downloader

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	utp "github.com/anacrolix/go-utp"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/netguard"
)

/*
	The torrent client

	anacrolix/torrent would compile libutp (C++) and SQLite (C) as soon as
	cgo is on, which needs a C++ compiler and breaks the link on some
	Windows toolchains. Every build uses the pure Go code instead, cgo on or
	off: go.mod replaces both C libraries with the empty stand-ins in
	third_party/go-libutp and third_party/llsqlite-adapter, uTP is the pure
	Go one (below) and piece completion is bolt or in memory, never SQLite.
*/

func init() {
	//With cgo on, go-utp's default is libutp, whose stand-in makes no sockets
	utp.Default = utp.PureGo
}

// btHooks let tests change the client before it starts and see each
// torrent added.
type btHooks struct {
	config func(*torrent.ClientConfig)
	added  func(*torrent.Torrent)
}

type btClient struct {
	cl   *torrent.Client
	port int
}

// quietHandler passes only warnings and errors of the torrent library on to
// the system log: its info and debug output is far too chatty.
type quietHandler struct {
	inner slog.Handler
}

func (h *quietHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return level >= slog.LevelError && h.inner.Enabled(ctx, level)
}
func (h *quietHandler) Handle(ctx context.Context, r slog.Record) error {
	return h.inner.Handle(ctx, r)
}
func (h *quietHandler) WithAttrs(a []slog.Attr) slog.Handler {
	return &quietHandler{inner: h.inner.WithAttrs(a)}
}
func (h *quietHandler) WithGroup(name string) slog.Handler {
	return &quietHandler{inner: h.inner.WithGroup(name)}
}

func quietLogger() *slog.Logger {
	return slog.New(&quietHandler{inner: logger.NewSlog("Downloader").Handler()})
}

// torrentClient returns the shared torrent client, starting it if needed.
func (m *Manager) torrentClient() (*btClient, error) {
	m.btMu.Lock()
	defer m.btMu.Unlock()
	if m.bt != nil {
		return m.bt, nil
	}
	srv := m.ServerSettings()
	if !srv.TorrentEnabled {
		return nil, ErrTorrentDisabled
	}
	defaultDir := filepath.Join(m.dataDir, "torrent", "default")
	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = defaultDir
	cfg.DefaultStorage = storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   defaultDir,
		PieceCompletion: storage.NewMapPieceCompletion(),
		DisableMmap:     true,
	})
	cfg.ListenPort = srv.TorrentPort
	cfg.NoDefaultPortForwarding = !srv.TorrentUPnP
	cfg.Seed = true
	cfg.DisableWebtorrent = true
	cfg.DownloadRateLimiter = m.down
	cfg.UploadRateLimiter = m.up
	cfg.Slogger = quietLogger()
	if !srv.TorrentLAN {
		//Trackers, web seeds and metadata sources come from the torrent, so
		//anyone adding one could point them at the local network
		dial := newDialer(false)
		cfg.TrackerDialContext = dial
		cfg.HTTPDialContext = dial
		cfg.TrackerListenPacket = func(network, addr string) (net.PacketConn, error) {
			pc, err := net.ListenPacket(network, addr)
			if err != nil {
				return nil, err
			}
			return netguard.PacketConn{PacketConn: pc}, nil
		}
		cfg.MetainfoSourcesClient = &http.Client{
			Timeout:   time.Minute,
			Transport: &http.Transport{DialContext: dial},
		}
	}
	if m.btHooks.config != nil {
		m.btHooks.config(cfg)
	}
	cl, err := torrent.NewClient(cfg)
	if err != nil && cfg.ListenPort != 0 {
		m.logf(err, "Cannot listen on torrent port %d, using a random port", cfg.ListenPort)
		cfg.ListenPort = 0
		cl, err = torrent.NewClient(cfg)
	}
	if err != nil {
		m.btError = err.Error()
		return nil, err
	}
	m.btError = ""
	m.bt = &btClient{cl: cl, port: cl.LocalPort()}
	return m.bt, nil
}

// closeTorrentClient stops the shared torrent client.
func (m *Manager) closeTorrentClient() {
	m.btMu.Lock()
	bt := m.bt
	m.bt = nil
	m.btMu.Unlock()
	if bt != nil {
		bt.cl.Close()
	}
}

// torrentSpec builds what the client needs to add a task's torrent.
func (m *Manager) torrentSpec(t *Task) (*torrent.TorrentSpec, error) {
	metaPath := filepath.Join(m.torrentDir(t.ID), metaFileName)
	if data, err := os.ReadFile(metaPath); err == nil {
		mi, _, err := parseTorrent(data)
		if err != nil {
			return nil, err
		}
		spec, err := torrent.TorrentSpecFromMetaInfoErr(mi)
		if err != nil {
			return nil, permanent("This .torrent file is damaged: " + err.Error())
		}
		if t.URL != "" {
			//Trackers of the magnet link that the info may not list
			if mag, err := metainfo.ParseMagnetV2Uri(t.URL); err == nil && len(mag.Trackers) > 0 {
				spec.Trackers = append(spec.Trackers, mag.Trackers)
			}
		}
		return spec, nil
	}
	if t.URL == "" {
		return nil, permanent("The .torrent file of this download is missing")
	}
	spec, err := torrent.TorrentSpecFromMagnetUri(t.URL)
	if err != nil {
		return nil, permanent("This magnet link is not valid: " + err.Error())
	}
	return spec, nil
}

// torrentRun decides the folder (or file) name of a torrent the moment its
// storage opens, which for a magnet link is when its info arrives.
type torrentRun struct {
	m    *Manager
	j    *job
	mu   sync.Mutex
	root string
}

func (tr *torrentRun) rootName(info *metainfo.Info) string {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if tr.root != "" {
		return tr.root
	}
	t := tr.j.snapshot()
	if t.NameFixed && t.Name != "" {
		tr.root = t.Name
		return tr.root
	}
	want := sanitizeName(info.BestName())
	name := tr.m.reserveName(t.ID, t.Owner, t.Folder, tr.j.folder, want, ConflictRename)
	tr.j.update(func(t *Task) {
		t.Name = name
		t.NameFixed = true
	})
	tr.root = name
	return name
}

func (tr *torrentRun) filePath(o storage.FilePathMakerOpts) string {
	parts := []string{tr.rootName(o.Info)}
	if o.Info.IsDir() {
		parts = append(parts, sanitizePath(o.File.BestPath())...)
	}
	return filepath.Join(parts...)
}

// relPath is the path of file i relative to the destination folder.
func relPath(root string, info *metainfo.Info, f TorrentFile) string {
	if !info.IsDir() {
		return root
	}
	return path.Join(append([]string{root}, sanitizePath(strings.Split(f.Path, "/"))...)...)
}

func (m *Manager) runTorrent(ctx context.Context, j *job) error {
	bt, err := m.torrentClient()
	if err != nil {
		if errors.Is(err, ErrTorrentDisabled) {
			return permanent(err.Error())
		}
		return err
	}
	t := j.snapshot()
	metaDir := m.torrentDir(j.id)
	if err := os.MkdirAll(metaDir, 0700); err != nil {
		return err
	}
	base := j.folder.LocalPath()
	staged := base == ""
	if staged {
		base = m.stagingDir(j.id)
		if err := os.MkdirAll(base, 0700); err != nil {
			return err
		}
	}
	j.update(func(t *Task) { t.Staged = staged })

	spec, err := m.torrentSpec(&t)
	if err != nil {
		return err
	}
	completion, err := storage.NewBoltPieceCompletion(metaDir)
	if err != nil {
		return err
	}
	tr := &torrentRun{m: m, j: j}
	store := storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir: base,
		TorrentDirMaker: func(baseDir string, _ *metainfo.Info, _ metainfo.Hash) string {
			return baseDir
		},
		FilePathMaker:   tr.filePath,
		PieceCompletion: completion,
		DisableMmap:     true,
		Logger:          quietLogger(),
	})
	defer store.Close()
	spec.Storage = store
	if t.Name != "" {
		spec.DisplayName = t.Name
	}

	tor, isNew, err := bt.cl.AddTorrentSpec(spec)
	if err != nil {
		return err
	}
	if !isNew {
		return permanent("This torrent is already being downloaded on this server")
	}
	defer tor.Drop()
	if m.btHooks.added != nil {
		m.btHooks.added(tor)
	}

	//A magnet link first needs the torrent's info from other peers
	j.rs.setPhase(PhaseMetadata)
	metaWait := time.NewTicker(time.Second)
	for waiting := true; waiting; {
		select {
		case <-ctx.Done():
			metaWait.Stop()
			return ctx.Err()
		case <-tor.GotInfo():
			waiting = false
		case <-metaWait.C:
			st := tor.Stats()
			j.rs.mu.Lock()
			j.rs.peers, j.rs.seeds = st.ActivePeers, st.ConnectedSeeders
			j.rs.mu.Unlock()
		}
	}
	metaWait.Stop()
	metaPath := filepath.Join(metaDir, metaFileName)
	if fileSize(metaPath) <= 0 {
		var buf bytes.Buffer
		mi := tor.Metainfo()
		if err := mi.Write(&buf); err == nil {
			writeFileAtomic(metaPath, buf.Bytes())
		}
	}
	info := tor.Info()
	files := torrentFiles(info)
	root := tr.rootName(info)
	j.update(func(t *Task) {
		t.Files = files
		t.Name = root
		if len(t.Selected) > 0 {
			if sel, err := cleanSelection(t.Selected, len(files)); err == nil {
				t.Selected = normalizeSelection(sel, files)
			} else {
				t.Selected = nil
			}
		}
		t.Size = t.selectedSize()
	})
	t = j.snapshot()

	torFiles := tor.Files()
	var size int64
	for i, f := range torFiles {
		if i < len(files) && files[i].Path != "" && t.fileSelected(i) {
			f.SetPriority(torrent.PiecePriorityNormal)
			size += f.Length()
		} else {
			f.SetPriority(torrent.PiecePriorityNone)
		}
	}
	j.rs.size.Store(size)
	completeOf := func() (int64, []int64, bool) {
		var done int64
		perFile := make([]int64, len(torFiles))
		complete := true
		for i, f := range torFiles {
			d := f.BytesCompleted()
			perFile[i] = d
			if i < len(files) && files[i].Path != "" && t.fileSelected(i) {
				done += d
				if d < f.Length() {
					complete = false
				}
			}
		}
		return done, perFile, complete
	}
	if done, _, _ := completeOf(); size-done > 0 && !j.folder.HaveSpace(size-done) {
		return permanent("There is not enough space in your storage quota for this torrent")
	}

	baseUploaded := t.Uploaded
	report := func() bool {
		done, perFile, complete := completeOf()
		st := tor.Stats()
		j.rs.done.Store(done)
		j.rs.uploaded.Store(baseUploaded + st.BytesWrittenData.Int64())
		j.rs.mu.Lock()
		j.rs.peers, j.rs.seeds = st.ActivePeers, st.ConnectedSeeders
		j.rs.fileDone = perFile
		j.rs.mu.Unlock()
		return complete
	}
	save := func() {
		done, up := j.rs.done.Load(), j.rs.uploaded.Load()
		j.update(func(t *Task) {
			t.Done = done
			t.Uploaded = up
		})
	}

	if t.State != StateSeeding {
		j.rs.setPhase(PhaseDownloading)
		ticker := time.NewTicker(time.Second)
		lastSave := time.Now()
		for !report() {
			select {
			case <-ctx.Done():
				ticker.Stop()
				save()
				return ctx.Err()
			case <-ticker.C:
			}
			if time.Since(lastSave) > checkpointEvery {
				lastSave = time.Now()
				save()
			}
		}
		ticker.Stop()
		save()
	}

	//Every chosen file is complete
	if staged {
		j.rs.setPhase(PhaseMoving)
		//Let go of the files before copying them
		tor.Drop()
		store.Close()
		for i, f := range files {
			if f.Path == "" || !t.fileSelected(i) {
				continue
			}
			rel := relPath(root, info, f)
			src := filepath.Join(base, filepath.FromSlash(rel))
			if fileSize(src) < 0 && fileSize(src+".part") >= 0 {
				src += ".part"
			}
			if err := j.folder.Place(rel, src); err != nil {
				return permanent("Cannot save " + rel + ": " + err.Error())
			}
		}
		os.RemoveAll(base)
		j.update(func(t *Task) { t.Adopted = true })
		return nil
	}
	if !t.Adopted {
		for i, f := range files {
			if f.Path != "" && t.fileSelected(i) {
				j.folder.Adopt(relPath(root, info, f))
			}
		}
		j.update(func(t *Task) { t.Adopted = true })
	}

	//Seeding gives back to the swarm, up to the user's ratio or time
	us := m.UserSettings(t.Owner)
	if !us.Seeds() {
		return nil
	}
	seedStart := t.SeedStart
	if seedStart == 0 {
		seedStart = nowMillis()
	}
	j.update(func(t *Task) {
		t.State = StateSeeding
		t.SeedStart = seedStart
		if t.Finished == 0 {
			t.Finished = nowMillis()
		}
	})
	j.notifyDone()
	m.wake()
	j.rs.setPhase(PhaseSeeding)
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	lastSave := time.Now()
	for {
		report()
		us := m.UserSettings(t.Owner)
		if !us.Seeds() {
			//Turned off while seeding: stop now
			save()
			return nil
		}
		if size > 0 && float64(j.rs.uploaded.Load())/float64(size) >= us.SeedRatio {
			save()
			return nil
		}
		if us.SeedHours > 0 && nowMillis() > seedStart+int64(us.SeedHours*3600*1000) {
			save()
			return nil
		}
		if time.Since(lastSave) > 30*time.Second {
			lastSave = time.Now()
			save()
		}
		select {
		case <-ctx.Done():
			save()
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
