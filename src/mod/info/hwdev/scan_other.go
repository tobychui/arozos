//go:build !windows && !linux

package hwdev

type noScanner struct{}

func hostScanner() scanner { return noScanner{} }

func (noScanner) scan() ([]*Device, error) { return nil, ErrUnsupported }

func (noScanner) revision() string { return "" }
