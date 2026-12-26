//go:build darwin

package hwdev

import "imuslab.com/arozos/mod/info/macinfo"

func hostScanner() scanner {
	host, err := macinfo.Open()
	if err != nil {
		return brokenScanner{err}
	}
	return &regScanner{host}
}

// brokenScanner stands in when macOS lacks a function that is needed
type brokenScanner struct{ err error }

func (b brokenScanner) scan() ([]*Device, error) { return nil, b.err }

func (b brokenScanner) revision() string { return "" }
