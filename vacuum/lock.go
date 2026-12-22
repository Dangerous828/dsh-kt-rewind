package vacuum

import (
	"errors"
	"os"
)

// ErrLocked reports that another process (normally a live DSH write handle)
// holds the session's kernel write lock.
var ErrLocked = errors.New("session is in use: session.lock is held by another process")

// fileLock is a held session lock. Release closes the descriptor, which drops
// the kernel lock; the lock file itself is never removed, matching DSH.
type fileLock struct {
	f *os.File
}

// Release drops the lock. Repeated calls and a nil receiver are harmless.
func (l *fileLock) Release() {
	if l != nil && l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
}
