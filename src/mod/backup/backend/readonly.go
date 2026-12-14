package backend

import (
	"context"
	"io"
	"time"
)

// ReadOnlyStore wraps s so every write fails with ErrReadOnly. The restore
// tools open targets this way, so inspecting a backup can never change it.
func ReadOnlyStore(s Store) Store {
	return readOnlyStore{s}
}

// ReadOnlyTree is ReadOnlyStore for a Tree.
func ReadOnlyTree(t Tree) Tree {
	return readOnlyTree{t}
}

type readOnlyStore struct {
	Store
}

func (readOnlyStore) Put(context.Context, string, io.Reader, int64) error {
	return ErrReadOnly
}

func (readOnlyStore) Delete(context.Context, string) error {
	return ErrReadOnly
}

type readOnlyTree struct {
	Tree
}

func (readOnlyTree) Put(context.Context, string, io.Reader, int64) error {
	return ErrReadOnly
}

func (readOnlyTree) Delete(context.Context, string) error {
	return ErrReadOnly
}

func (readOnlyTree) MkdirAll(context.Context, string) error {
	return ErrReadOnly
}

func (readOnlyTree) Rename(context.Context, string, string) error {
	return ErrReadOnly
}

func (readOnlyTree) SetModTime(context.Context, string, time.Time) error {
	return ErrReadOnly
}

func (readOnlyTree) RemoveDir(context.Context, string) error {
	return ErrReadOnly
}
