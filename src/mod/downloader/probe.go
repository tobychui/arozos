package downloader

import (
	"context"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/anacrolix/torrent/metainfo"
)

// ProbeResult describes what a link or .torrent file would download, for
// the add dialog.
type ProbeResult struct {
	Kind        string        `json:"kind"`
	Name        string        `json:"name"`
	Size        int64         `json:"size"` //-1 when unknown
	Resumable   bool          `json:"resumable"`
	ContentType string        `json:"contentType,omitempty"`
	InfoHash    string        `json:"infoHash,omitempty"`
	Files       []TorrentFile `json:"files,omitempty"` //Torrent files; padding files have an empty path
	Trackers    int           `json:"trackers,omitempty"`
}

// Probe looks at a link (or .torrent file) without downloading it.
func (m *Manager) Probe(ctx context.Context, owner string, req AddRequest) (ProbeResult, error) {
	if len(req.Torrent) > 0 {
		return probeTorrentData(req.Torrent)
	}
	raw := strings.TrimSpace(req.URL)
	kind, err := kindOf(raw)
	if err != nil {
		return ProbeResult{}, err
	}
	headers, err := cleanHeaders(req.Headers)
	if err != nil {
		return ProbeResult{}, err
	}
	allowPrivate := m.host.IsAdmin(owner)
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	t := &Task{URL: raw, Headers: headers, Username: req.Username, Password: req.Password}

	switch kind {
	case KindTorrent:
		mag, err := metainfo.ParseMagnetV2Uri(raw)
		if err != nil {
			return ProbeResult{}, permanent("This magnet link is not valid: " + err.Error())
		}
		res := ProbeResult{Kind: KindTorrent, Name: sanitizeName(mag.DisplayName), Size: -1, Resumable: true, Trackers: len(mag.Trackers)}
		if mag.DisplayName == "" {
			res.Name = ""
		}
		if mag.InfoHash.Ok {
			res.InfoHash = mag.InfoHash.Value.HexString()
		}
		return res, nil

	case KindHTTP:
		if looksLikeTorrentURL(raw) {
			if data, err := m.fetchTorrentFile(ctx, owner, raw, headers); err == nil {
				return probeTorrentData(data)
			}
		}
		client := m.newHTTPClient(allowPrivate)
		defer client.CloseIdleConnections()
		hreq, err := httpRequest(ctx, t, 0, 0)
		if err != nil {
			return ProbeResult{}, err
		}
		resp, err := client.Do(hreq)
		if err != nil {
			return ProbeResult{}, httpError(ctx, err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			return ProbeResult{Kind: KindHTTP, Name: nameFromResponse(resp, raw), Size: 0}, nil
		}
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
			return ProbeResult{}, &httpStatusError{code: resp.StatusCode, status: resp.Status}
		}
		res := ProbeResult{
			Kind:        KindHTTP,
			Name:        nameFromResponse(resp, raw),
			Size:        resp.ContentLength,
			ContentType: resp.Header.Get("Content-Type"),
		}
		if resp.StatusCode == http.StatusPartialContent {
			if _, _, total, ok := contentRange(resp.Header.Get("Content-Range")); ok {
				res.Size = total
				res.Resumable = total > 0
			}
		}
		if strings.HasPrefix(res.ContentType, "application/x-bittorrent") {
			if data, err := m.fetchTorrentFile(ctx, owner, raw, headers); err == nil {
				return probeTorrentData(data)
			}
		}
		return res, nil

	case KindFTP:
		c, p, err := dialFTP(ctx, t, allowPrivate)
		if err != nil {
			return ProbeResult{}, err
		}
		defer c.Quit()
		size, err := c.FileSize(p)
		if err != nil {
			size = -1
		}
		return ProbeResult{Kind: KindFTP, Name: sanitizeName(path.Base(p)), Size: size, Resumable: size > 0}, nil

	case KindSFTP:
		sess, p, err := m.dialSFTP(ctx, t, allowPrivate)
		if err != nil {
			return ProbeResult{}, err
		}
		defer sess.Close()
		info, err := sess.sftp.Stat(p)
		if err != nil {
			return ProbeResult{}, permanent("The SFTP server cannot find " + p)
		}
		return ProbeResult{Kind: KindSFTP, Name: sanitizeName(path.Base(p)), Size: info.Size(), Resumable: true}, nil
	}
	return ProbeResult{}, permanent("Unknown link type")
}

func probeTorrentData(data []byte) (ProbeResult, error) {
	mi, info, err := parseTorrent(data)
	if err != nil {
		return ProbeResult{}, err
	}
	files := torrentFiles(&info)
	var size int64
	for _, f := range files {
		if f.Path != "" {
			size += f.Size
		}
	}
	trackers := 0
	for _, tier := range mi.UpvertedAnnounceList() {
		trackers += len(tier)
	}
	return ProbeResult{
		Kind:      KindTorrent,
		Name:      sanitizeName(info.BestName()),
		Size:      size,
		Resumable: true,
		InfoHash:  mi.HashInfoBytes().HexString(),
		Files:     files,
		Trackers:  trackers,
	}, nil
}
