package downloader

import (
	"net/url"
	"strings"
)

// Task is one download, as saved in tasks/<id>.json.
type Task struct {
	ID          string            `json:"id"`
	Owner       string            `json:"owner"`
	Kind        string            `json:"kind"`
	URL         string            `json:"url"`                //Source link; "" for a torrent added from a file
	Name        string            `json:"name"`               //File (or torrent folder) name in Folder
	NameFixed   bool              `json:"nameFixed"`          //The user chose the name: the server's file name is not used
	Folder      string            `json:"folder"`             //Destination folder (virtual path, ends with "/")
	State       string            `json:"state"`              //One of the State constants
	Error       string            `json:"error,omitempty"`    //Why it failed, or why it is waiting to retry
	Created     int64             `json:"created"`            //Unix milliseconds
	Started     int64             `json:"started,omitempty"`  //Last start, unix milliseconds
	Finished    int64             `json:"finished,omitempty"` //Unix milliseconds
	Order       int64             `json:"order"`              //Queue position, smallest first
	Size        int64             `json:"size"`               //Bytes, -1 while unknown
	Done        int64             `json:"done"`               //Bytes downloaded
	Resumable   bool              `json:"resumable"`          //Can continue where it stopped
	Connections int               `json:"connections"`        //Connections asked for (http)
	Headers     map[string]string `json:"headers,omitempty"`  //Extra request headers (http)
	Username    string            `json:"username,omitempty"` //Login (http basic auth, ftp, sftp)
	Password    string            `json:"password,omitempty"`
	Checksum    string            `json:"checksum,omitempty"`   //"algo:hex", checked when complete
	ChecksumOK  *bool             `json:"checksumOk,omitempty"` //Result of the check
	Conflict    string            `json:"conflict"`             //What to do when the name is taken
	Segments    []Segment         `json:"segments,omitempty"`   //Ranges of a multi connection download
	Validator   string            `json:"validator,omitempty"`  //ETag or Last-Modified of the remote file
	Staged      bool              `json:"staged,omitempty"`     //Data is in the staging folder, not in Folder
	Attempts    int               `json:"attempts,omitempty"`   //Automatic retries used
	RetryAt     int64             `json:"retryAt,omitempty"`    //Unix milliseconds of the next automatic retry
	Notified    bool              `json:"notified,omitempty"`   //The user was told it finished

	//Torrents
	InfoHash  string        `json:"infoHash,omitempty"`
	Files     []TorrentFile `json:"files,omitempty"`     //Files of the torrent, once its info is known
	Selected  []int         `json:"selected,omitempty"`  //Indexes of the files to download, nil for all
	Uploaded  int64         `json:"uploaded,omitempty"`  //Bytes uploaded over all sessions
	SeedStart int64         `json:"seedStart,omitempty"` //When seeding began, unix milliseconds
	Adopted   bool          `json:"adopted,omitempty"`   //The finished files were counted to the quota
}

// Segment is one byte range of a multi connection download. End is
// inclusive; Done counts the bytes written from Start.
type Segment struct {
	Start int64 `json:"start"`
	End   int64 `json:"end"`
	Done  int64 `json:"done"`
}

// TorrentFile is one file of a torrent.
type TorrentFile struct {
	Path string `json:"path"` //Path inside the torrent, "/" separated
	Size int64  `json:"size"`
}

// TaskView is a task as shown to its owner.
type TaskView struct {
	ID          string        `json:"id"`
	Kind        string        `json:"kind"`
	URL         string        `json:"url"`
	Name        string        `json:"name"`
	Folder      string        `json:"folder"`
	Path        string        `json:"path"` //Folder + name
	State       string        `json:"state"`
	Phase       string        `json:"phase,omitempty"`
	Error       string        `json:"error,omitempty"`
	Size        int64         `json:"size"`
	Done        int64         `json:"done"`
	Progress    float64       `json:"progress"` //0 to 100, -1 when the size is unknown
	Speed       int64         `json:"speed"`    //Bytes per second
	UpSpeed     int64         `json:"upSpeed"`
	ETA         int64         `json:"eta"` //Seconds, -1 when unknown
	Resumable   bool          `json:"resumable"`
	Connections int           `json:"connections"` //Open connections (http) or connected peers (torrent)
	Created     int64         `json:"created"`
	Started     int64         `json:"started,omitempty"`
	Finished    int64         `json:"finished,omitempty"`
	Order       int64         `json:"order"`
	Checksum    string        `json:"checksum,omitempty"`
	ChecksumOK  *bool         `json:"checksumOk,omitempty"`
	Segments    []Segment     `json:"segments,omitempty"`
	Attempts    int           `json:"attempts,omitempty"`
	RetryAt     int64         `json:"retryAt,omitempty"`
	Torrent     *TorrentView  `json:"torrent,omitempty"`
	Headers     []string      `json:"headers,omitempty"` //Names of the extra headers (values are not sent back)
	HasLogin    bool          `json:"hasLogin,omitempty"`
	files       []TorrentFile //unexported: only used to build Torrent
}

// TorrentView holds the torrent details of a task.
type TorrentView struct {
	InfoHash  string            `json:"infoHash"`
	Peers     int               `json:"peers"`
	Seeds     int               `json:"seeds"`
	Uploaded  int64             `json:"uploaded"`
	Ratio     float64           `json:"ratio"`
	SeedRatio float64           `json:"seedRatio"`
	SeedUntil int64             `json:"seedUntil,omitempty"` //Unix milliseconds seeding stops at, 0 for no time limit
	Files     []TorrentFileView `json:"files"`
}

// TorrentFileView is one file of a torrent with its progress.
type TorrentFileView struct {
	Index    int    `json:"index"`
	Path     string `json:"path"`
	Size     int64  `json:"size"`
	Done     int64  `json:"done"`
	Selected bool   `json:"selected"`
}

// fileSelected reports whether file index i of a torrent is downloaded.
func (t *Task) fileSelected(i int) bool {
	if t.Selected == nil {
		return true
	}
	for _, s := range t.Selected {
		if s == i {
			return true
		}
	}
	return false
}

// selectedSize is the size of the selected files of a torrent; padding
// files (empty path) do not count.
func (t *Task) selectedSize() int64 {
	var size int64
	for i, f := range t.Files {
		if f.Path != "" && t.fileSelected(i) {
			size += f.Size
		}
	}
	return size
}

// normalizeSelection keeps only real files and returns nil when every file
// of the torrent is chosen.
func normalizeSelection(sel []int, files []TorrentFile) []int {
	if sel == nil {
		return nil
	}
	chosen := map[int]bool{}
	for _, i := range sel {
		chosen[i] = true
	}
	out := []int{}
	all := true
	for i, f := range files {
		if f.Path == "" {
			continue
		}
		if chosen[i] {
			out = append(out, i)
		} else {
			all = false
		}
	}
	if all {
		return nil
	}
	return out
}

// finished reports whether the task will not download anything more.
func (t *Task) finished() bool {
	return t.State == StateCompleted || t.State == StateSeeding
}

// displayURL strips the password from a link before it is shown.
func displayURL(raw string) string {
	if strings.HasPrefix(strings.ToLower(raw), "magnet:") {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	if _, has := u.User.Password(); has {
		u.User = url.UserPassword(u.User.Username(), "xxxxx")
	}
	return u.String()
}

// copyTask returns a deep copy of t, safe to use outside the manager lock.
func copyTask(t *Task) Task {
	c := *t
	if t.Headers != nil {
		c.Headers = make(map[string]string, len(t.Headers))
		for k, v := range t.Headers {
			c.Headers[k] = v
		}
	}
	c.Segments = append([]Segment(nil), t.Segments...)
	c.Files = append([]TorrentFile(nil), t.Files...)
	if t.Selected != nil {
		c.Selected = append([]int{}, t.Selected...)
	}
	if t.ChecksumOK != nil {
		ok := *t.ChecksumOK
		c.ChecksumOK = &ok
	}
	return c
}
