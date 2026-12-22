//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package vacuum

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// acquireSessionLock takes a non-blocking exclusive flock(2) on the session's
// lock file, the same arbiter DSH's SessionWriteLease uses (LOCK_EX|LOCK_NB on
// session.lock). It never truncates the lock file.
//
// When create is false (dry-run) and the lock file is absent, no writer has
// materialized this session's lock and (nil, nil) is returned. When create is
// true the lock file is created if absent, mode 0600, matching DSH's durable
// lock-file convention (DSH never removes it).
func acquireSessionLock(path string, create bool) (*fileLock, error) {
	for attempt := 0; attempt < 3; attempt++ {
		flags := os.O_RDONLY
		if create {
			flags = os.O_RDWR | os.O_CREATE
		}
		f, err := os.OpenFile(path, flags, 0o600)
		if err != nil {
			if !create && errors.Is(err, os.ErrNotExist) {
				return nil, nil
			}
			return nil, fmt.Errorf("open session lock %s: %w", path, err)
		}
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			_ = f.Close()
			if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
				return nil, fmt.Errorf("%w (%s)", ErrLocked, path)
			}
			return nil, fmt.Errorf("flock session lock %s: %w", path, err)
		}
		// A POSIX flock names an inode, not a path. Verify the locked inode is
		// still what session.lock points at, and retry if it was replaced.
		var held, current syscall.Stat_t
		if err := syscall.Fstat(int(f.Fd()), &held); err != nil {
			_ = f.Close()
			return nil, fmt.Errorf("fstat session lock %s: %w", path, err)
		}
		if err := syscall.Stat(path, &current); err != nil {
			_ = f.Close()
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("stat session lock %s: %w", path, err)
		}
		if held.Dev == current.Dev && held.Ino == current.Ino {
			return &fileLock{f: f}, nil
		}
		_ = f.Close()
	}
	return nil, fmt.Errorf("%w: could not lock a stable %s", ErrLocked, path)
}
