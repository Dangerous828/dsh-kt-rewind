package vacuum

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// bodyFrameTargetBytes bounds the plaintext carried by one rewritten event
// frame. Frames always end on a JSONL record boundary; a single row larger
// than this limit gets a frame of its own.
const bodyFrameTargetBytes = 1 << 20

// VacuumOptions configures one vacuum operation.
type VacuumOptions struct {
	// Target is a session directory or a canonical session.v4.jsonl.zstd path.
	Target string
	// KeepThroughSeq keeps events with seq <= N. N=0 keeps only the header;
	// N>=1 keeps events seq 0..N. N must not exceed the log's max seq.
	KeepThroughSeq int64
	DryRun         bool
	NoBackup       bool
	BackupDir      string
	Yes            bool
	// Stdin/Stderr are used only for the interactive confirmation prompt.
	Stdin  io.Reader
	Stderr io.Writer
	// Now overrides the backup timestamp source in tests.
	Now func() time.Time
}

// Summary is the machine-readable outcome of a vacuum run.
type Summary struct {
	Mode           string `json:"mode"` // vacuum | dry-run | noop
	LogPath        string `json:"log_path"`
	SessionID      string `json:"session_id"`
	FormatVersion  int64  `json:"format_version"`
	KeepThroughSeq int64  `json:"keep_through_seq"`
	EventsTotal    int    `json:"events_total"`
	EventsKept     int    `json:"events_kept"`
	EventsDropped  int    `json:"events_dropped"`
	MaxSeqBefore   int64  `json:"max_seq_before"`
	MaxSeqAfter    int64  `json:"max_seq_after"`
	FramesBefore   int    `json:"frames_before"`
	FramesAfter    int    `json:"frames_after"`
	BytesBefore    int64  `json:"bytes_before"`
	BytesAfter     int64  `json:"bytes_after"`
	BackupPath     string `json:"backup_path,omitempty"`
	DryRun         bool   `json:"dry_run"`
	Noop           bool   `json:"noop"`
	Written        bool   `json:"written"`
}

type verifySpec struct {
	headerRaw   []byte
	keptRows    [][]byte
	framesAfter int
}

// verifyWrittenFile is a package-internal seam so tests can simulate a
// post-publish verification failure and exercise rollback.
var verifyWrittenFile = func(path string, spec verifySpec) error {
	return verifyVacuumOutput(path, spec)
}

// planKept maps --keep-through-seq to the number of leading events to keep.
func planKept(total int, keepThrough int64) (int, error) {
	if keepThrough < 0 {
		return 0, fmt.Errorf("keep-through-seq must be >= 0, got %d", keepThrough)
	}
	if total == 0 {
		return 0, nil
	}
	maxSeq := int64(total - 1)
	if keepThrough > maxSeq {
		return 0, fmt.Errorf("keep-through-seq %d is out of range: log has %d event(s), max seq is %d", keepThrough, total, maxSeq)
	}
	if keepThrough == 0 {
		// Explicit contract: --keep-through-seq 0 keeps only the header.
		return 0, nil
	}
	return int(keepThrough) + 1, nil
}

// encodeVacuumOutput rewrites the header and the first kept events as a fresh
// multi-frame, checksummed Zstandard stream. Rows are copied byte-for-byte.
func encodeVacuumOutput(log *Log, kept int) ([]byte, int, error) {
	enc, err := newZstdEncoder()
	if err != nil {
		return nil, 0, fmt.Errorf("init zstd encoder: %w", err)
	}
	defer enc.Close()

	out := make([]byte, 0, len(log.Bytes)+1024)
	out = append(out, enc.EncodeAll(log.Header.Raw, nil)...)
	framesAfter := 1

	chunk := make([]byte, 0, bodyFrameTargetBytes)
	flush := func() {
		if len(chunk) == 0 {
			return
		}
		out = append(out, enc.EncodeAll(chunk, nil)...)
		framesAfter++
		chunk = chunk[:0]
	}
	for i := 0; i < kept; i++ {
		raw := log.Events[i].Raw
		if len(chunk) > 0 && len(chunk)+len(raw) > bodyFrameTargetBytes {
			flush()
		}
		chunk = append(chunk, raw...)
	}
	flush()
	return out, framesAfter, nil
}

// verifyVacuumOutput re-reads a written log from disk and checks the header,
// event count, seq contiguity, row bytes, frame count, checksum flags and
// that every frame decodes as Zstandard and every row parses as JSONL.
func verifyVacuumOutput(path string, spec verifySpec) error {
	log, err := LoadLog(path)
	if err != nil {
		return err
	}
	if log.TornStart >= 0 {
		return fmt.Errorf("rewritten log has a torn tail at byte %d", log.TornStart)
	}
	if !bytes.Equal(log.Header.Raw, spec.headerRaw) {
		return fmt.Errorf("header bytes differ from the original header")
	}
	if len(log.Events) != len(spec.keptRows) {
		return fmt.Errorf("event count is %d, expected %d", len(log.Events), len(spec.keptRows))
	}
	if len(log.Frames) != spec.framesAfter {
		return fmt.Errorf("frame count is %d, expected %d", len(log.Frames), spec.framesAfter)
	}
	for i, frame := range log.Frames {
		if !frameHasChecksum(log.Bytes, frame) {
			return fmt.Errorf("frame %d at byte %d has no content checksum", i, frame.Start)
		}
	}
	for i, row := range log.Events {
		if row.Seq != int64(i) {
			return fmt.Errorf("row %d has seq %d, expected %d", i, row.Seq, i)
		}
		if !bytes.Equal(row.Raw, spec.keptRows[i]) {
			return fmt.Errorf("row %d bytes differ from the original", i)
		}
	}
	return nil
}

// Vacuum performs the offline truncation described by opts.
func Vacuum(opts VacuumOptions) (*Summary, error) {
	if opts.KeepThroughSeq < 0 {
		return nil, fmt.Errorf("keep-through-seq must be >= 0, got %d", opts.KeepThroughSeq)
	}
	if opts.NoBackup && opts.BackupDir != "" {
		return nil, fmt.Errorf("--backup-dir cannot be combined with --no-backup")
	}
	logPath, sessionDir, err := resolveLogTarget(opts.Target)
	if err != nil {
		return nil, err
	}

	// Occupancy check: take the same non-blocking kernel flock DSH's write
	// lease holds for the whole life of a write handle. Hold it until done.
	lockPath := filepath.Join(sessionDir, LeaseFilename)
	lock, err := acquireSessionLock(lockPath, !opts.DryRun)
	if err != nil {
		return nil, err
	}
	defer lock.Release()

	log, err := LoadLog(logPath)
	if err != nil {
		return nil, err
	}
	if log.TornStart >= 0 {
		return nil, fmt.Errorf("session log %s has a torn Zstandard tail at byte %d: refusing; open the session in DSH once so its writer repairs the torn tail, then retry", logPath, log.TornStart)
	}
	if err := verifyPathIdentity(logPath, log.Header); err != nil {
		return nil, err
	}

	total := len(log.Events)
	kept, err := planKept(total, opts.KeepThroughSeq)
	if err != nil {
		return nil, err
	}

	s := &Summary{
		LogPath:        logPath,
		SessionID:      log.Header.ID,
		FormatVersion:  log.Header.Version,
		KeepThroughSeq: opts.KeepThroughSeq,
		EventsTotal:    total,
		EventsKept:     kept,
		EventsDropped:  total - kept,
		MaxSeqBefore:   int64(total - 1),
		MaxSeqAfter:    int64(kept - 1),
		FramesBefore:   len(log.Frames),
		BytesBefore:    int64(len(log.Bytes)),
		DryRun:         opts.DryRun,
	}

	if kept == total {
		s.Noop = true
		s.FramesAfter = len(log.Frames)
		s.BytesAfter = int64(len(log.Bytes))
		if opts.DryRun {
			s.Mode = "dry-run"
		} else {
			s.Mode = "noop"
		}
		return s, nil
	}

	out, framesAfter, err := encodeVacuumOutput(log, kept)
	if err != nil {
		return nil, fmt.Errorf("encode vacuumed log: %w", err)
	}
	s.FramesAfter = framesAfter
	s.BytesAfter = int64(len(out))
	if opts.DryRun {
		s.Mode = "dry-run"
		return s, nil
	}
	s.Mode = "vacuum"

	confirmed, err := confirmVacuum(&opts, s)
	if err != nil {
		return nil, err
	}
	if !confirmed {
		return nil, fmt.Errorf("aborted: confirmation declined; nothing was written")
	}

	if !opts.NoBackup {
		now := time.Now()
		if opts.Now != nil {
			now = opts.Now()
		}
		backupPath, err := createBackup(sessionDir, opts.BackupDir, filepath.Base(logPath), log.Bytes, now)
		if err != nil {
			return nil, fmt.Errorf("create backup: %w", err)
		}
		s.BackupPath = backupPath
	}

	spec := verifySpec{headerRaw: log.Header.Raw, keptRows: make([][]byte, kept), framesAfter: framesAfter}
	for i := 0; i < kept; i++ {
		spec.keptRows[i] = log.Events[i].Raw
	}

	// Stage into a synced temporary file in the same directory, verify the
	// staged bytes, then atomically rename over the original.
	tmpPath, err := writeTempSynced(sessionDir, out)
	if err != nil {
		return nil, fmt.Errorf("stage vacuumed log: %w", err)
	}
	if err := verifyVacuumOutput(tmpPath, spec); err != nil {
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("staged log failed verification, original untouched: %w", err)
	}
	if err := os.Rename(tmpPath, logPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("publish vacuumed log: %w", err)
	}
	if err := syncDir(sessionDir); err != nil {
		if rbErr := rollbackOriginal(sessionDir, logPath, log); rbErr != nil {
			return nil, fmt.Errorf("directory fsync failed (%v) and rollback failed (%v); backup: %s", err, rbErr, s.BackupPath)
		}
		return nil, fmt.Errorf("directory fsync failed (%v); original log restored; backup: %s", err, s.BackupPath)
	}

	if err := verifyWrittenFile(logPath, spec); err != nil {
		if rbErr := rollbackOriginal(sessionDir, logPath, log); rbErr != nil {
			return nil, fmt.Errorf("post-write verification failed (%v) and rollback failed (%v); backup: %s", err, rbErr, s.BackupPath)
		}
		return nil, fmt.Errorf("post-write verification failed (%v); original log restored; backup: %s", err, s.BackupPath)
	}
	s.Written = true
	return s, nil
}

func rollbackOriginal(sessionDir, logPath string, original *Log) error {
	tmpPath, err := writeTempSynced(sessionDir, original.Bytes)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpPath, logPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := syncDir(sessionDir); err != nil {
		return err
	}
	restored, err := LoadLog(logPath)
	if err != nil {
		return err
	}
	if !bytes.Equal(restored.Bytes, original.Bytes) {
		return fmt.Errorf("restored bytes differ from the original")
	}
	return nil
}

func confirmVacuum(opts *VacuumOptions, s *Summary) (bool, error) {
	if opts.Yes {
		return true, nil
	}
	in := opts.Stdin
	if in == nil {
		in = os.Stdin
	}
	errOut := opts.Stderr
	if errOut == nil {
		errOut = os.Stderr
	}
	fmt.Fprintf(errOut, "About to drop %d event(s) from %s: keep %d of %d event(s), new max seq %d.\n",
		s.EventsDropped, s.LogPath, s.EventsKept, s.EventsTotal, s.MaxSeqAfter)
	fmt.Fprintf(errOut, "Proceed? [y/N] ")
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && len(line) == 0 {
		return false, fmt.Errorf("aborted: no confirmation available on stdin (pass --yes to skip the prompt)")
	}
	answer := strings.ToLower(strings.TrimSpace(line))
	return answer == "y" || answer == "yes", nil
}

func createBackup(sessionDir, backupDir, logName string, data []byte, now time.Time) (string, error) {
	dir := sessionDir
	if backupDir != "" {
		abs, err := filepath.Abs(backupDir)
		if err != nil {
			return "", fmt.Errorf("resolve backup dir %s: %w", backupDir, err)
		}
		if err := os.MkdirAll(abs, 0o700); err != nil {
			return "", fmt.Errorf("create backup dir %s: %w", abs, err)
		}
		dir = abs
	}
	stamp := now.Format("20060102-150405")
	for i := 0; i < 1000; i++ {
		name := fmt.Sprintf("%s.bak-%s", logName, stamp)
		if i > 0 {
			name = fmt.Sprintf("%s.bak-%s-%d", logName, stamp, i)
		}
		p := filepath.Join(dir, name)
		f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			if os.IsExist(err) {
				continue
			}
			return "", fmt.Errorf("create backup %s: %w", p, err)
		}
		fail := func(cause error) (string, error) {
			_ = f.Close()
			_ = os.Remove(p)
			return "", cause
		}
		if _, err := f.Write(data); err != nil {
			return fail(fmt.Errorf("write backup %s: %w", p, err))
		}
		if err := f.Sync(); err != nil {
			return fail(fmt.Errorf("fsync backup %s: %w", p, err))
		}
		if err := f.Close(); err != nil {
			_ = os.Remove(p)
			return "", fmt.Errorf("close backup %s: %w", p, err)
		}
		if err := syncDir(dir); err != nil {
			return "", fmt.Errorf("fsync backup dir %s: %w", dir, err)
		}
		return p, nil
	}
	return "", fmt.Errorf("could not allocate a unique backup name in %s", dir)
}

// writeTempSynced writes data to a fresh 0600 temporary file in dir, fsyncs
// it, closes it, and returns its path. The caller renames or removes it.
func writeTempSynced(dir string, data []byte) (string, error) {
	f, err := os.CreateTemp(dir, ".session.vacuum-*.tmp")
	if err != nil {
		return "", err
	}
	name := f.Name()
	fail := func(cause error) (string, error) {
		_ = f.Close()
		_ = os.Remove(name)
		return "", cause
	}
	if err := f.Chmod(0o600); err != nil {
		return fail(err)
	}
	if _, err := f.Write(data); err != nil {
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

// syncDir fsyncs a directory entry so a rename is crash-durable. Filesystems
// that reject fsync on directories (EINVAL) are tolerated.
func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	syncErr := f.Sync()
	closeErr := f.Close()
	if syncErr != nil && !errors.Is(syncErr, syscall.EINVAL) {
		return syncErr
	}
	return closeErr
}
