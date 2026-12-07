# go-libutp stand-in

An empty, pure Go module with the import path `github.com/anacrolix/go-libutp`,
which `src/go.mod` uses in place of the real one:

```
replace github.com/anacrolix/go-libutp => ./third_party/go-libutp
```

The real package wraps libutp, the C++ uTP library, through cgo.
[anacrolix/go-utp](https://github.com/anacrolix/go-utp), which the Web
Downloader's torrent client uses, compiles it whenever cgo is on. That needs a
C++ compiler and breaks the link on some Windows toolchains, and ArozOS has no
use for it: every build uses go-utp's pure Go implementation instead
(`utp.Default = utp.PureGo` in `src/mod/downloader/torrent_client.go`).

This module only has the names go-utp's `libutp.go` refers to, so go-utp
compiles with cgo on. Making a socket always fails with `ErrNotBuilt`. When a
torrent library upgrade brings a go-utp that uses more of go-libutp, the cgo
build (CI runs one) stops compiling; add the missing names here.

Written for ArozOS; no code of the real go-libutp is included.
