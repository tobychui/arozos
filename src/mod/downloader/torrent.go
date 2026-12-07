package downloader

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"

	"github.com/anacrolix/torrent/metainfo"
)

/*
	BitTorrent downloads

	One anacrolix/torrent client serves every user, so the server listens
	on one port. It starts with the first torrent and stops when an admin
	changes its settings. Each task gets its own storage: files are written
	straight into the destination folder ("name.part" until complete) when
	that folder is on a local disk, or into the staging folder and copied
	over at the end otherwise. Which pieces are done is kept in a small
	database in torrent/<id>/, next to the .torrent file (saved as soon as a
	magnet link's info arrives), so pausing and restarts lose nothing.
*/

const metaFileName = "meta.torrent"

// parseTorrent reads a .torrent file.
func parseTorrent(data []byte) (*metainfo.MetaInfo, metainfo.Info, error) {
	mi, err := metainfo.Load(bytes.NewReader(data))
	if err != nil {
		return nil, metainfo.Info{}, permanent("This is not a valid .torrent file")
	}
	info, err := mi.UnmarshalInfo()
	if err != nil {
		return nil, metainfo.Info{}, permanent("This .torrent file is damaged: " + err.Error())
	}
	return mi, info, nil
}

// torrentFiles lists the files of a torrent, padding files included so
// the indexes match the torrent's own.
func torrentFiles(info *metainfo.Info) []TorrentFile {
	var files []TorrentFile
	for fi := range info.UpvertedFilesIter() {
		p := info.BestName()
		if info.IsDir() {
			p = strings.Join(fi.BestPath(), "/")
		}
		if strings.Contains(fi.Attr, "p") {
			p = ""
		}
		files = append(files, TorrentFile{Path: p, Size: fi.Length})
	}
	return files
}

// prepareTorrent fills in a new torrent task from a .torrent file or a
// magnet link, and keeps the .torrent file for later.
func (m *Manager) prepareTorrent(t *Task, data []byte, selected []int) error {
	if len(data) > 0 {
		mi, info, err := parseTorrent(data)
		if err != nil {
			return err
		}
		t.InfoHash = mi.HashInfoBytes().HexString()
		t.Name = sanitizeName(info.BestName())
		t.Files = torrentFiles(&info)
		t.Size = t.selectedSize()
		if len(selected) > 0 {
			sel, err := cleanSelection(selected, len(t.Files))
			if err != nil {
				return err
			}
			t.Selected = normalizeSelection(sel, t.Files)
			if t.Selected != nil && len(t.Selected) == 0 {
				return permanent("Choose at least one file")
			}
			t.Size = t.selectedSize()
		}
		dir := m.torrentDir(t.ID)
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dir, metaFileName), data, 0600)
	}
	mag, err := metainfo.ParseMagnetV2Uri(t.URL)
	if err != nil {
		return permanent("This magnet link is not valid: " + err.Error())
	}
	if mag.InfoHash.Ok {
		t.InfoHash = mag.InfoHash.Value.HexString()
	} else if mag.V2InfoHash.Ok {
		t.InfoHash = mag.V2InfoHash.Value.HexString()
	} else {
		return permanent("This magnet link has no info hash")
	}
	if mag.DisplayName != "" {
		t.Name = sanitizeName(mag.DisplayName)
	}
	return nil
}
