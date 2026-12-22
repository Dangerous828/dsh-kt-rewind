//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly)

package vacuum

import (
	"fmt"
	"runtime"
)

// acquireSessionLock degrades fail-closed on platforms without a POSIX
// flock(2) binding: DSH uses a per-login-session Win32 semaphore there, so a
// safe occupancy check is not available and vacuum refuses to write.
func acquireSessionLock(path string, create bool) (*fileLock, error) {
	return nil, fmt.Errorf("session lock verification (flock on %s) is not supported on %s; refusing to vacuum without occupancy check", path, runtime.GOOS)
}
