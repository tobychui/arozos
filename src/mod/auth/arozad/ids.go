package arozad

import (
	"crypto/rand"
	"fmt"
	"strings"
	"sync"

	"imuslab.com/arozos/mod/database"
)

/*
	ids.go

	The user and group numbers Linux and NAS boxes need, and a unique id for
	every account. ArozOS has neither, so they are given out here. A number
	is never given out twice: files on another machine belong to a number,
	and must not end up with somebody else after an account was removed.
*/

const (
	kindUser  = "id/user/"
	kindGroup = "id/group/"
	keyNextID = "id/next"

	//Above the numbers Linux gives to accounts and to systemd, and below
	//those it hands to containers
	firstID = 70000
)

type idRecord struct {
	Number int64  `json:"number"`
	UUID   string `json:"uuid"`
}

type idBook struct {
	db *database.Database

	mu      sync.Mutex
	next    int64
	records map[string]idRecord //By kind and name
}

func loadIDs(db *database.Database) (*idBook, error) {
	b := &idBook{db: db, next: firstID, records: map[string]idRecord{}}
	if db.KeyExists(table, keyNextID) {
		if err := db.Read(table, keyNextID, &b.next); err != nil {
			return nil, err
		}
	}
	for _, kind := range []string{kindUser, kindGroup} {
		err := readAll(db, kind, func(name string, record idRecord) {
			b.records[kind+name] = record
			if record.Number >= b.next {
				b.next = record.Number + 1
			}
		})
		if err != nil {
			return nil, err
		}
	}
	return b, nil
}

func newUUID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	raw[6] = raw[6]&0x0f | 0x40
	raw[8] = raw[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:]), nil
}

// known reports whether a name has a record already
func (b *idBook) known(kind, name string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.records[kind+name]
	return ok
}

// of returns the record of a name and makes one for a new name
func (b *idBook) of(kind, name string) (idRecord, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if record, ok := b.records[kind+name]; ok {
		return record, nil
	}
	uuid, err := newUUID()
	if err != nil {
		return idRecord{}, err
	}
	record := idRecord{Number: b.next, UUID: uuid}
	//The counter first: a number may be skipped, but not used twice
	if err := b.db.Write(table, keyNextID, b.next+1); err != nil {
		return idRecord{}, err
	}
	b.next++
	if err := b.db.Write(table, kind+name, record); err != nil {
		return idRecord{}, err
	}
	b.records[kind+name] = record
	return record, nil
}

func (b *idBook) forget(kind, name string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, ok := b.records[kind+name]; ok {
		delete(b.records, kind+name)
		b.db.Delete(table, kind+name)
	}
}

// keepOnly forgets everybody of a kind who is gone. An empty list is taken
// for a failure to read the accounts and changes nothing.
func (b *idBook) keepOnly(kind string, names []string) {
	if len(names) == 0 {
		return
	}
	present := map[string]bool{}
	for _, name := range names {
		present[kind+name] = true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for key := range b.records {
		if strings.HasPrefix(key, kind) && !present[key] {
			delete(b.records, key)
			b.db.Delete(table, key)
		}
	}
}
