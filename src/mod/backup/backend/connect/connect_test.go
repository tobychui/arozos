package connect

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

// Every kind goes through the dialer, so a policy that refuses an address
// covers all of them.
func TestOpenUsesTheDialer(t *testing.T) {
	refused := errors.New("refused by policy")
	opts := remote.Options{Timeout: 5 * time.Second, Dial: func(context.Context, string, string) (net.Conn, error) {
		return nil, refused
	}}
	tests := []string{
		"sftp://u@192.0.2.1/x?hostkey=SHA256:abc",
		"smb://u@192.0.2.1/share/x",
		"ftp://u@192.0.2.1/x",
		"ftps://u@192.0.2.1:990/x",
		"webdav://u@192.0.2.1/x",
		"webdavs://u@192.0.2.1/x",
		"s3://key@192.0.2.1/bucket/x",
	}
	for _, spec := range tests {
		cfg, err := remote.ParseURL(spec)
		if err != nil {
			t.Fatalf("ParseURL(%q): %v", spec, err)
		}
		_, err = Open(context.Background(), cfg, remote.Secret{Password: "pw"}, opts)
		if !errors.Is(err, refused) && !strings.Contains(errString(err), refused.Error()) {
			t.Errorf("Open(%s) = %v, want the dialer's refusal", spec, err)
		}
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestOpenUnknown(t *testing.T) {
	if _, err := Open(context.Background(), remote.Config{Scheme: "gopher", Host: "h"}, remote.Secret{}, remote.Options{}); err == nil {
		t.Fatalf("Open of an unknown kind succeeded")
	}
}

func TestTreeAndTimes(t *testing.T) {
	tree := memory.New(memory.Options{ModTimePrecision: time.Millisecond})
	if got, err := Tree(tree); err != nil || got == nil {
		t.Fatalf("Tree(memory) = %v, %v", got, err)
	}
	if !KeepsTimes(tree) {
		t.Fatalf("memory tree should keep times")
	}
	var store backend.Store = backend.ReadOnlyStore(tree)
	if _, err := Tree(store); !errors.Is(err, ErrNotTree) {
		t.Fatalf("Tree(store) = %v, want ErrNotTree", err)
	}
	if KeepsTimes(store) {
		t.Fatalf("a store cannot keep times")
	}
	if err := Prepare(context.Background(), store, true); err != nil {
		t.Fatalf("Prepare(store) = %v", err)
	}
}
