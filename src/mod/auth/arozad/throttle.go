package arozad

import (
	"sync"
	"time"
)

/*
	throttle.go

	Slows down guessing of passwords over LDAP. The first wrong ones cost
	nothing, as apps like to try a password twice; then the waiting time
	doubles. It counts per name and address, so somebody guessing from one
	place does not lock the owner out everywhere.
*/

const (
	freeAttempts  = 4
	longestWait   = 5 * time.Minute
	forgetAfter   = 15 * time.Minute
	maxThrottled  = 10000
	throttleShare = maxThrottled / 10
)

type attempts struct {
	failures int
	last     time.Time
	until    time.Time
}

type throttle struct {
	mu      sync.Mutex
	records map[string]*attempts
}

func newThrottle() *throttle { return &throttle{records: map[string]*attempts{}} }

// wait is how long somebody has to wait before the next attempt
func (t *throttle) wait(key string) time.Duration {
	t.mu.Lock()
	defer t.mu.Unlock()
	if record := t.records[key]; record != nil {
		if left := record.until.Sub(now()); left > 0 {
			return left
		}
	}
	return 0
}

func (t *throttle) failed(key string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	moment := now()
	record := t.records[key]
	if record == nil || moment.Sub(record.last) > forgetAfter {
		if record == nil && len(t.records) >= maxThrottled {
			t.makeRoom(moment)
		}
		record = &attempts{}
		t.records[key] = record
	}
	record.failures++
	record.last = moment
	if over := record.failures - freeAttempts; over > 0 {
		wait := longestWait
		if over < 10 {
			wait = min(longestWait, time.Second<<uint(over))
		}
		record.until = moment.Add(wait)
	}
}

func (t *throttle) worked(key string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.records, key)
}

// makeRoom drops old records, and any others when those are too few
func (t *throttle) makeRoom(moment time.Time) {
	for key, record := range t.records {
		if moment.Sub(record.last) > forgetAfter {
			delete(t.records, key)
		}
	}
	for key := range t.records {
		if len(t.records) <= maxThrottled-throttleShare {
			return
		}
		delete(t.records, key)
	}
}
