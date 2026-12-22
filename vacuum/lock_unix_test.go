//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package vacuum

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"syscall"
	"testing"
)

func holdLock(t *testing.T, path string) *os.File {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatalf("open lock for holding: %v", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		t.Fatalf("hold flock: %v", err)
	}
	return f
}

func TestVacuumRefusesWhileSessionLockHeld(t *testing.T) {
	f := newDefaultFixture(t, 5)
	holder := holdLock(t, f.lockPath)

	_, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true})
	if err == nil || !errors.Is(err, ErrLocked) {
		holder.Close()
		t.Fatalf("expected ErrLocked, got %v", err)
	}
	if !bytes.Equal(f.readLog(), f.original) {
		holder.Close()
		t.Fatalf("busy refusal modified the log")
	}
	if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
		holder.Close()
		t.Fatalf("busy refusal created backup: %v", bs)
	}
	if ts := tempsIn(dirNames(t, f.dir)); len(ts) != 0 {
		holder.Close()
		t.Fatalf("busy refusal created temp files: %v", ts)
	}

	// Dry-run also reports the session as in use.
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, DryRun: true}); !errors.Is(err, ErrLocked) {
		holder.Close()
		t.Fatalf("expected dry-run ErrLocked, got %v", err)
	}

	// CLI surfaces the refusal with exit code 1.
	var out, errOut bytes.Buffer
	code := Run([]string{"vacuum", f.dir, "--keep-through-seq", "1", "--yes"}, strings.NewReader(""), &out, &errOut)
	if code != 1 || !strings.Contains(errOut.String(), "in use") {
		holder.Close()
		t.Fatalf("CLI busy: code=%d stderr=%q", code, errOut.String())
	}

	// Releasing the holder (as a closing DSH write handle would) unblocks vacuum.
	if err := holder.Close(); err != nil {
		t.Fatalf("release holder: %v", err)
	}
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true})
	if err != nil {
		t.Fatalf("Vacuum after release: %v", err)
	}
	if !sum.Written || sum.EventsKept != 2 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
}

func TestVacuumCreatesMissingLockAndReleasesIt(t *testing.T) {
	f := newDefaultFixture(t, 4)
	if err := os.Remove(f.lockPath); err != nil {
		t.Fatalf("remove lock: %v", err)
	}
	// Dry-run must not create the lock file.
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, DryRun: true}); err != nil {
		t.Fatalf("dry-run without lock: %v", err)
	}
	if _, err := os.Stat(f.lockPath); !os.IsNotExist(err) {
		t.Fatalf("dry-run created session.lock (err=%v)", err)
	}
	// Real run creates it, keeps it, and drops the flock afterwards.
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true})
	if err != nil {
		t.Fatalf("Vacuum without lock: %v", err)
	}
	if !sum.Written {
		t.Fatalf("expected write")
	}
	info, err := os.Stat(f.lockPath)
	if err != nil {
		t.Fatalf("lock file not created: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("lock mode = %o, want 600", info.Mode().Perm())
	}
	if info.Size() != 0 {
		t.Fatalf("lock size = %d, want 0", info.Size())
	}
	// A fresh flock must succeed immediately, proving vacuum released its lock.
	fresh := holdLock(t, f.lockPath)
	_ = fresh.Close()
}
