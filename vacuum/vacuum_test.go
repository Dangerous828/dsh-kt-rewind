package vacuum

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

const (
	testID  = "session-11111111-2222-3333-4444-555555555555"
	testCwd = "/Users/test/project/demo"
)

type fixture struct {
	t          *testing.T
	root       string
	id         string
	cwd        string
	dir        string
	logPath    string
	lockPath   string
	headerRaw  []byte
	rows       [][]byte
	original   []byte
	frameCount int
}

func testHeader(id, cwd string, version int) []byte {
	m := map[string]any{
		"type":            "session",
		"version":         version,
		"id":              id,
		"createdAt":       int64(1766300000000),
		"isSeeded":        false,
		"delegationDepth": 0,
	}
	if cwd != "" {
		m["cwd"] = cwd
	}
	b, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return append(b, '\n')
}

func testEvent(seq int, typ string) []byte {
	return []byte(fmt.Sprintf("{\"type\":%q,\"seq\":%d,\"time\":%d,\"data\":{\"text\":\"event-%d\"}}\n",
		typ, seq, 1766300000000+int64(seq), seq))
}

func encodeZstdFrame(t *testing.T, plain []byte) []byte {
	t.Helper()
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1), zstd.WithEncoderCRC(true))
	if err != nil {
		t.Fatalf("new zstd writer: %v", err)
	}
	defer enc.Close()
	return enc.EncodeAll(plain, nil)
}

func newFixtureBase(t *testing.T, id, cwd string) *fixture {
	t.Helper()
	project := "_no-cwd"
	if cwd != "" {
		project = projectKey(cwd)
	}
	encID, err := encodeSegment(id)
	if err != nil {
		t.Fatalf("encodeSegment: %v", err)
	}
	root := t.TempDir()
	dir := filepath.Join(root, project, encID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir session dir: %v", err)
	}
	return &fixture{
		t: t, root: root, id: id, cwd: cwd, dir: dir,
		logPath:  filepath.Join(dir, CanonicalLogFilename),
		lockPath: filepath.Join(dir, LeaseFilename),
	}
}

func (f *fixture) writeFrames(frames ...[]byte) {
	f.t.Helper()
	var all []byte
	for _, fr := range frames {
		all = append(all, fr...)
	}
	if err := os.WriteFile(f.logPath, all, 0o600); err != nil {
		f.t.Fatalf("write log: %v", err)
	}
	if err := os.WriteFile(f.lockPath, nil, 0o600); err != nil {
		f.t.Fatalf("write lock: %v", err)
	}
	f.original = all
	f.frameCount = len(frames)
}

// newDefaultFixture builds header frame + one frame per event, mimicking a
// session that appended one batch per frame.
func newDefaultFixture(t *testing.T, n int) *fixture {
	t.Helper()
	f := newFixtureBase(t, testID, testCwd)
	f.headerRaw = testHeader(testID, testCwd, 4)
	frames := [][]byte{encodeZstdFrame(t, f.headerRaw)}
	for i := 0; i < n; i++ {
		row := testEvent(i, "user/message")
		f.rows = append(f.rows, row)
		frames = append(frames, encodeZstdFrame(t, row))
	}
	f.writeFrames(frames...)
	return f
}

func (f *fixture) readLog() []byte {
	f.t.Helper()
	b, err := os.ReadFile(f.logPath)
	if err != nil {
		f.t.Fatalf("read log: %v", err)
	}
	return b
}

func dirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func backupsIn(names []string) []string {
	var out []string
	for _, n := range names {
		if strings.Contains(n, ".bak-") {
			out = append(out, n)
		}
	}
	return out
}

func tempsIn(names []string) []string {
	var out []string
	for _, n := range names {
		if strings.HasPrefix(n, ".session.vacuum-") && strings.HasSuffix(n, ".tmp") {
			out = append(out, n)
		}
	}
	return out
}

func TestProjectKeyAndEncodeSegmentMatchRealDSHNames(t *testing.T) {
	const realCwd = "/Users/cpuser/Code/kTool/h3-demo-repro/evaluation-20261029/t2va-run"
	const realDir = "--Users-cpuser-Code-kTool-h3-demo-repro-evaluation-20261029-t2va-run--"
	if got := projectKey(realCwd); got != realDir {
		t.Fatalf("projectKey mismatch: got %q want %q", got, realDir)
	}
	const realID = "session-3f94f7ae-a0f0-4b0c-a98b-66a55a3a8f8c"
	if got, err := encodeSegment(realID); err != nil || got != realID {
		t.Fatalf("encodeSegment(%q) = %q, %v", realID, got, err)
	}
	if got, _ := encodeSegment("."); got != "~002E" {
		t.Fatalf("encodeSegment(.) = %q", got)
	}
	if got, _ := encodeSegment(".."); got != "~002E~002E" {
		t.Fatalf("encodeSegment(..) = %q", got)
	}
	if got, _ := encodeSegment("a/b~c"); got != "a~002Fb~007Ec" {
		t.Fatalf("encodeSegment escape = %q", got)
	}
	if got := projectKey(""); got != "--root--" {
		t.Fatalf("projectKey(empty) = %q", got)
	}
}

func TestInspectFixture(t *testing.T) {
	f := newDefaultFixture(t, 5)
	res, err := Inspect(f.dir)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if res.SessionID != testID || res.FormatVersion != 4 {
		t.Fatalf("unexpected header stats: %+v", res)
	}
	if res.Events != 5 || res.MinSeq != 0 || res.MaxSeq != 4 {
		t.Fatalf("unexpected seq stats: %+v", res)
	}
	if res.Frames != 6 {
		t.Fatalf("frames = %d, want 6", res.Frames)
	}
	if res.HasTornTail || res.TornTail != -1 {
		t.Fatalf("unexpected torn tail: %+v", res)
	}
	if res.Bytes != int64(len(f.original)) {
		t.Fatalf("bytes = %d, want %d", res.Bytes, len(f.original))
	}
	if res.HeaderLine != string(bytes.TrimSuffix(f.headerRaw, []byte("\n"))) {
		t.Fatalf("header line mismatch: %q", res.HeaderLine)
	}
}

func TestInspectRealSampleReadOnly(t *testing.T) {
	const real = "/Users/cpuser/.dsh/sessions/--Users-cpuser-Code-kTool-h3-demo-repro-evaluation-20261029-t2va-run--/session-3f94f7ae-a0f0-4b0c-a98b-66a55a3a8f8c/session.v4.jsonl.zstd"
	if _, err := os.Stat(real); err != nil {
		t.Skip("real DSH sample not present on this machine")
	}
	res, err := Inspect(real)
	if err != nil {
		t.Fatalf("Inspect(real): %v", err)
	}
	if res.SessionID != "session-3f94f7ae-a0f0-4b0c-a98b-66a55a3a8f8c" || res.FormatVersion != 4 {
		t.Fatalf("unexpected real header stats: %+v", res)
	}
	if res.Events != 261 || res.MinSeq != 0 || res.MaxSeq != 260 {
		t.Fatalf("unexpected real event stats: %+v", res)
	}
	if res.Frames <= 1 || res.HasTornTail {
		t.Fatalf("unexpected real frame stats: %+v", res)
	}
}

func TestVacuumNormalTruncation(t *testing.T) {
	f := newDefaultFixture(t, 6)
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 3, Yes: true})
	if err != nil {
		t.Fatalf("Vacuum: %v", err)
	}
	if sum.Mode != "vacuum" || !sum.Written || sum.Noop || sum.DryRun {
		t.Fatalf("unexpected summary flags: %+v", sum)
	}
	if sum.EventsTotal != 6 || sum.EventsKept != 4 || sum.EventsDropped != 2 {
		t.Fatalf("unexpected counts: %+v", sum)
	}
	if sum.MaxSeqBefore != 5 || sum.MaxSeqAfter != 3 {
		t.Fatalf("unexpected seq bounds: %+v", sum)
	}
	if sum.FramesBefore != 7 || sum.FramesAfter != 2 {
		t.Fatalf("unexpected frames: %+v", sum)
	}
	if sum.BytesBefore != int64(len(f.original)) {
		t.Fatalf("bytesBefore = %d, want %d", sum.BytesBefore, len(f.original))
	}
	newBytes := f.readLog()
	if sum.BytesAfter != int64(len(newBytes)) {
		t.Fatalf("bytesAfter = %d, actual %d", sum.BytesAfter, len(newBytes))
	}

	// Default backup sits beside the log, contains the exact original bytes.
	if filepath.Dir(sum.BackupPath) != f.dir {
		t.Fatalf("backup dir = %s, want %s", filepath.Dir(sum.BackupPath), f.dir)
	}
	if !strings.HasPrefix(filepath.Base(sum.BackupPath), CanonicalLogFilename+".bak-") {
		t.Fatalf("unexpected backup name %s", sum.BackupPath)
	}
	backupBytes, err := os.ReadFile(sum.BackupPath)
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	if !bytes.Equal(backupBytes, f.original) {
		t.Fatalf("backup bytes differ from original")
	}
	info, err := os.Stat(sum.BackupPath)
	if err != nil {
		t.Fatalf("stat backup: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("backup mode = %o, want 600", info.Mode().Perm())
	}

	// Rewritten log re-inspects cleanly and keeps rows byte-identical.
	res, err := Inspect(f.logPath)
	if err != nil {
		t.Fatalf("Inspect after vacuum: %v", err)
	}
	if res.Events != 4 || res.MinSeq != 0 || res.MaxSeq != 3 || res.Frames != 2 || res.HasTornTail {
		t.Fatalf("unexpected post-vacuum stats: %+v", res)
	}
	log, err := LoadLog(f.logPath)
	if err != nil {
		t.Fatalf("LoadLog after vacuum: %v", err)
	}
	if !bytes.Equal(log.Header.Raw, f.headerRaw) {
		t.Fatalf("header bytes changed")
	}
	for i := 0; i < 4; i++ {
		if !bytes.Equal(log.Events[i].Raw, f.rows[i]) {
			t.Fatalf("row %d differs from original", i)
		}
	}

	// No temp leftovers; lock file kept and released.
	names := dirNames(t, f.dir)
	if temps := tempsIn(names); len(temps) != 0 {
		t.Fatalf("temp files left behind: %v", temps)
	}
	if _, err := os.Stat(f.lockPath); err != nil {
		t.Fatalf("lock file was removed: %v", err)
	}
}

func TestVacuumKeepThroughSeqSemantics(t *testing.T) {
	t.Run("zero keeps only header", func(t *testing.T) {
		f := newDefaultFixture(t, 5)
		sum, err := Vacuum(VacuumOptions{Target: f.logPath, KeepThroughSeq: 0, Yes: true})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		if sum.EventsKept != 0 || sum.EventsDropped != 5 || sum.MaxSeqAfter != -1 || sum.FramesAfter != 1 {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		res, err := Inspect(f.dir)
		if err != nil {
			t.Fatalf("Inspect: %v", err)
		}
		if res.Events != 0 || res.MinSeq != -1 || res.MaxSeq != -1 || res.Frames != 1 {
			t.Fatalf("unexpected stats: %+v", res)
		}
		log, err := LoadLog(f.logPath)
		if err != nil {
			t.Fatalf("LoadLog: %v", err)
		}
		if !bytes.Equal(log.Header.Raw, f.headerRaw) {
			t.Fatalf("header changed")
		}
		// The only frame decodes to exactly the header line.
		dec, _ := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
		defer dec.Close()
		plain, err := dec.DecodeAll(f.readLog(), nil)
		if err != nil {
			t.Fatalf("decode header-only output: %v", err)
		}
		if !bytes.Equal(plain, f.headerRaw) {
			t.Fatalf("header-only output plaintext = %q", plain)
		}
	})

	t.Run("one keeps seq 0 and 1", func(t *testing.T) {
		f := newDefaultFixture(t, 5)
		sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		if sum.EventsKept != 2 || sum.EventsDropped != 3 || sum.MaxSeqAfter != 1 {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		res, err := Inspect(f.dir)
		if err != nil || res.Events != 2 || res.MaxSeq != 1 {
			t.Fatalf("unexpected inspect: %+v, %v", res, err)
		}
	})

	t.Run("equals max seq is a no-op", func(t *testing.T) {
		f := newDefaultFixture(t, 4)
		sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 3, Yes: true})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		if !sum.Noop || sum.Written || sum.EventsKept != 4 || sum.EventsDropped != 0 || sum.Mode != "noop" {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		if !bytes.Equal(f.readLog(), f.original) {
			t.Fatalf("no-op modified the log")
		}
		if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
			t.Fatalf("no-op created backup: %v", bs)
		}
	})

	t.Run("exceeds max seq is refused", func(t *testing.T) {
		f := newDefaultFixture(t, 4)
		_, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 4, Yes: true})
		if err == nil || !strings.Contains(err.Error(), "out of range") {
			t.Fatalf("expected out-of-range error, got %v", err)
		}
		if !bytes.Equal(f.readLog(), f.original) {
			t.Fatalf("refused run modified the log")
		}
		if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
			t.Fatalf("refused run created backup: %v", bs)
		}
	})

	t.Run("header-only log is a no-op", func(t *testing.T) {
		f := newDefaultFixture(t, 0)
		sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 0, Yes: true})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		if !sum.Noop || sum.Written || sum.EventsTotal != 0 || sum.EventsKept != 0 || sum.EventsDropped != 0 {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		if !bytes.Equal(f.readLog(), f.original) {
			t.Fatalf("no-op modified the log")
		}
	})

	t.Run("negative is rejected", func(t *testing.T) {
		f := newDefaultFixture(t, 2)
		if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: -1, Yes: true}); err == nil {
			t.Fatalf("expected negative keep-through-seq to be rejected")
		}
	})
}

func TestVacuumDryRunWritesNothing(t *testing.T) {
	f := newDefaultFixture(t, 5)
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 2, DryRun: true})
	if err != nil {
		t.Fatalf("Vacuum dry-run: %v", err)
	}
	if !sum.DryRun || sum.Written || sum.Mode != "dry-run" || sum.BackupPath != "" {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	if sum.EventsKept != 3 || sum.EventsDropped != 2 || sum.MaxSeqAfter != 2 {
		t.Fatalf("unexpected counts: %+v", sum)
	}
	if sum.BytesAfter <= 0 || sum.BytesAfter >= sum.BytesBefore || sum.FramesAfter != 2 {
		t.Fatalf("unexpected planned sizes: %+v", sum)
	}
	if !bytes.Equal(f.readLog(), f.original) {
		t.Fatalf("dry-run modified the log")
	}
	names := dirNames(t, f.dir)
	if bs := backupsIn(names); len(bs) != 0 {
		t.Fatalf("dry-run created backup: %v", bs)
	}
	if ts := tempsIn(names); len(ts) != 0 {
		t.Fatalf("dry-run created temp files: %v", ts)
	}

	// Dry-run without --yes must not prompt.
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 2, DryRun: true, Stdin: strings.NewReader("")}); err != nil {
		t.Fatalf("dry-run should not require confirmation: %v", err)
	}
}

func TestVacuumBackupDirAndNoBackup(t *testing.T) {
	t.Run("backup-dir", func(t *testing.T) {
		f := newDefaultFixture(t, 5)
		bdir := filepath.Join(t.TempDir(), "nested", "backups")
		sum, err := Vacuum(VacuumOptions{
			Target: f.dir, KeepThroughSeq: 1, Yes: true, BackupDir: bdir,
			Now: func() time.Time { return time.Date(2026, 12, 21, 18, 45, 12, 0, time.UTC) },
		})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		want := filepath.Join(bdir, CanonicalLogFilename+".bak-20261221-184512")
		if sum.BackupPath != want {
			t.Fatalf("backup path = %q, want %q", sum.BackupPath, want)
		}
		b, err := os.ReadFile(want)
		if err != nil || !bytes.Equal(b, f.original) {
			t.Fatalf("backup in backup-dir wrong: %v", err)
		}
		if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
			t.Fatalf("unexpected backup in session dir: %v", bs)
		}
	})

	t.Run("backup name collision gets suffix", func(t *testing.T) {
		f := newDefaultFixture(t, 3)
		fixed := time.Date(2026, 12, 21, 18, 45, 12, 0, time.UTC)
		if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true, Now: func() time.Time { return fixed }}); err != nil {
			t.Fatalf("first Vacuum: %v", err)
		}
		sum2, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 0, Yes: true, Now: func() time.Time { return fixed }})
		if err != nil {
			t.Fatalf("second Vacuum: %v", err)
		}
		if !strings.HasSuffix(sum2.BackupPath, ".bak-20261221-184512-1") {
			t.Fatalf("expected collision suffix, got %s", sum2.BackupPath)
		}
	})

	t.Run("no-backup", func(t *testing.T) {
		f := newDefaultFixture(t, 5)
		sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true, NoBackup: true})
		if err != nil {
			t.Fatalf("Vacuum: %v", err)
		}
		if sum.BackupPath != "" || !sum.Written {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
			t.Fatalf("no-backup created backup: %v", bs)
		}
		res, err := Inspect(f.dir)
		if err != nil || res.Events != 2 {
			t.Fatalf("unexpected inspect after no-backup: %+v, %v", res, err)
		}
	})

	t.Run("backup-dir with no-backup rejected", func(t *testing.T) {
		f := newDefaultFixture(t, 2)
		if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 0, Yes: true, NoBackup: true, BackupDir: t.TempDir()}); err == nil {
			t.Fatalf("expected conflict error")
		}
	})
}

func TestVacuumConfirmationPrompt(t *testing.T) {
	f := newDefaultFixture(t, 4)
	var promptOut bytes.Buffer
	_, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Stdin: strings.NewReader("n\n"), Stderr: &promptOut})
	if err == nil || !strings.Contains(err.Error(), "aborted") {
		t.Fatalf("expected abort, got %v", err)
	}
	if !strings.Contains(promptOut.String(), "Proceed?") {
		t.Fatalf("prompt not shown: %q", promptOut.String())
	}
	if !bytes.Equal(f.readLog(), f.original) {
		t.Fatalf("declined run modified log")
	}
	if bs := backupsIn(dirNames(t, f.dir)); len(bs) != 0 {
		t.Fatalf("declined run created backup: %v", bs)
	}

	// EOF / empty stdin refuses without hanging.
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Stdin: strings.NewReader("")}); err == nil {
		t.Fatalf("expected refusal on empty stdin")
	}

	// "y" proceeds.
	promptOut.Reset()
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Stdin: strings.NewReader("y\n"), Stderr: &promptOut})
	if err != nil {
		t.Fatalf("confirmed Vacuum: %v", err)
	}
	if !sum.Written || sum.EventsKept != 2 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
}

func TestVacuumCorruptInputsRefused(t *testing.T) {
	buildValid := func(t *testing.T) (header []byte, rows [][]byte, frames [][]byte) {
		t.Helper()
		header = testHeader(testID, testCwd, 4)
		for i := 0; i < 3; i++ {
			rows = append(rows, testEvent(i, "user/message"))
		}
		frames = append(frames, encodeZstdFrame(t, header))
		for _, r := range rows {
			frames = append(frames, encodeZstdFrame(t, r))
		}
		return header, rows, frames
	}
	join := func(parts ...[]byte) []byte {
		var out []byte
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}

	cases := []struct {
		name string
		data func(t *testing.T) []byte
	}{
		{"empty file", func(t *testing.T) []byte { return nil }},
		{"garbage bytes", func(t *testing.T) []byte { return []byte("not a zstd frame at all") }},
		{"header only frame truncated", func(t *testing.T) []byte {
			_, _, frames := buildValid(t)
			return frames[0][:len(frames[0])/2]
		}},
		{"torn final frame", func(t *testing.T) []byte {
			_, _, frames := buildValid(t)
			return join(frames[0], frames[1], frames[2][:len(frames[2])-5])
		}},
		{"checksum corruption", func(t *testing.T) []byte {
			_, _, frames := buildValid(t)
			bad := append([]byte(nil), frames[2]...)
			bad[len(bad)-1] ^= 0xFF
			return join(frames[0], frames[1], bad)
		}},
		{"payload corruption", func(t *testing.T) []byte {
			_, _, frames := buildValid(t)
			bad := append([]byte(nil), frames[1]...)
			bad[len(bad)/2] ^= 0x55
			return join(frames[0], bad, frames[2])
		}},
		{"first frame holds header plus event", func(t *testing.T) []byte {
			header, rows, frames := buildValid(t)
			return join(encodeZstdFrame(t, append(append([]byte(nil), header...), rows[0]...)), frames[2])
		}},
		{"first frame missing newline", func(t *testing.T) []byte {
			header, _, frames := buildValid(t)
			return join(encodeZstdFrame(t, bytes.TrimSuffix(header, []byte("\n"))), frames[1])
		}},
		{"invalid JSON event row", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, []byte("{not json}\n")))
		}},
		{"non-contiguous seq", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, testEvent(0, "user/message")), encodeZstdFrame(t, testEvent(2, "user/message")))
		}},
		{"duplicate seq", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, testEvent(0, "user/message")), encodeZstdFrame(t, testEvent(0, "user/message")))
		}},
		{"first event seq not zero", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, testEvent(1, "user/message")))
		}},
		{"event missing seq", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, []byte(`{"type":"user/message","time":1,"data":{}}`+"\n")))
		}},
		{"event missing data", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, []byte(`{"type":"user/message","seq":0,"time":1}`+"\n")))
		}},
		{"event line without newline at frame end", func(t *testing.T) []byte {
			header, rows, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, bytes.TrimSuffix(rows[0], []byte("\n"))))
		}},
		{"empty line in event frame", func(t *testing.T) []byte {
			header, _, _ := buildValid(t)
			return join(encodeZstdFrame(t, header), encodeZstdFrame(t, []byte("\n")))
		}},
		{"header wrong type", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"other","version":4,"id":"`+testID+`","createdAt":1,"isSeeded":false,"delegationDepth":0}`+"\n"))
		}},
		{"header version 3", func(t *testing.T) []byte {
			return encodeZstdFrame(t, testHeader(testID, testCwd, 3))
		}},
		{"header missing isSeeded", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"session","version":4,"id":"`+testID+`","createdAt":1,"delegationDepth":0}`+"\n"))
		}},
		{"header unknown key", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"session","version":4,"id":"`+testID+`","createdAt":1,"isSeeded":false,"delegationDepth":0,"extra":1}`+"\n"))
		}},
		{"header retired sandboxMode", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"session","version":4,"id":"`+testID+`","createdAt":1,"isSeeded":false,"delegationDepth":0,"sandboxMode":"x"}`+"\n"))
		}},
		{"header bad origin", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"session","version":4,"id":"`+testID+`","createdAt":1,"isSeeded":false,"delegationDepth":0,"origin":"bogus"}`+"\n"))
		}},
		{"header relative cwd", func(t *testing.T) []byte {
			return encodeZstdFrame(t, []byte(`{"type":"session","version":4,"id":"`+testID+`","createdAt":1,"isSeeded":false,"delegationDepth":0,"cwd":"relative/path"}`+"\n"))
		}},
		{"zstd reserved block type", func(t *testing.T) []byte {
			_, _, frames := buildValid(t)
			bad := append([]byte(nil), frames[0]...)
			// Frame header is 4 magic + 1 descriptor + 1 window/content-size byte
			// for a small single-segment frame; set block type bits to 3.
			if len(bad) < 8 {
				t.Fatal("unexpected short frame")
			}
			bad[6] |= 0x06
			return bad
		}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixtureBase(t, testID, testCwd)
			data := tc.data(t)
			if err := os.WriteFile(f.logPath, data, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(f.lockPath, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 0, Yes: true}); err == nil {
				t.Fatalf("expected Vacuum to refuse corrupt input")
			}
			after, err := os.ReadFile(f.logPath)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(after, data) {
				t.Fatalf("refused vacuum modified the corrupt file")
			}
			names := dirNames(t, f.dir)
			if bs := backupsIn(names); len(bs) != 0 {
				t.Fatalf("refused vacuum created backup: %v", bs)
			}
			if ts := tempsIn(names); len(ts) != 0 {
				t.Fatalf("refused vacuum left temp files: %v", ts)
			}
		})
	}
}

func TestInspectTornTailReportsOffset(t *testing.T) {
	f := newDefaultFixture(t, 3)
	extra := encodeZstdFrame(t, testEvent(3, "user/message"))
	torn := append(append([]byte(nil), f.original...), extra[:len(extra)-3]...)
	if err := os.WriteFile(f.logPath, torn, 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := Inspect(f.dir)
	if err != nil {
		t.Fatalf("Inspect with torn tail: %v", err)
	}
	if !res.HasTornTail || res.TornTail != int64(len(f.original)) {
		t.Fatalf("torn tail offset = %d (has=%v), want %d", res.TornTail, res.HasTornTail, len(f.original))
	}
	if res.Events != 3 || res.Frames != 4 {
		t.Fatalf("unexpected stats with torn tail: %+v", res)
	}
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 1, Yes: true}); err == nil || !strings.Contains(err.Error(), "torn") {
		t.Fatalf("expected torn-tail refusal, got %v", err)
	}
}

func TestVacuumOutputReinspectAndSeqContiguous(t *testing.T) {
	f := newDefaultFixture(t, 7)
	if _, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 3, Yes: true}); err != nil {
		t.Fatalf("Vacuum: %v", err)
	}
	res, err := Inspect(f.dir)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if res.Events != 4 || res.MinSeq != 0 || res.MaxSeq != 3 || res.Frames != 2 || res.HasTornTail {
		t.Fatalf("unexpected stats: %+v", res)
	}
	data := f.readLog()
	scan, err := scanZstdFrames(data)
	if err != nil || scan.TornStart != -1 || len(scan.Frames) != 2 {
		t.Fatalf("structural scan: %+v, %v", scan, err)
	}
	for i, fr := range scan.Frames {
		if !frameHasChecksum(data, fr) {
			t.Fatalf("output frame %d is not checksummed", i)
		}
	}
	// Multi-frame streaming decode yields the header plus exactly the kept rows.
	zr, err := zstd.NewReader(bytes.NewReader(data), zstd.WithDecoderConcurrency(1))
	if err != nil {
		t.Fatalf("zstd reader: %v", err)
	}
	defer zr.Close()
	plain, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("multi-frame decode: %v", err)
	}
	lines := bytes.Split(bytes.TrimSuffix(plain, []byte("\n")), []byte("\n"))
	if len(lines) != 5 {
		t.Fatalf("decoded %d lines, want 5", len(lines))
	}
	var hdr map[string]any
	if err := json.Unmarshal(lines[0], &hdr); err != nil || hdr["type"] != "session" {
		t.Fatalf("first decoded line is not the session header: %v %s", err, lines[0])
	}
	for i, line := range lines[1:] {
		seq, typ, err := parseEventRow(line)
		if err != nil {
			t.Fatalf("line %d invalid: %v", i+1, err)
		}
		if seq != int64(i) || typ != "user/message" {
			t.Fatalf("line %d seq=%d type=%s", i+1, seq, typ)
		}
	}
}

func TestVacuumMultiBatchFrames(t *testing.T) {
	f := newFixtureBase(t, testID, testCwd)
	f.headerRaw = testHeader(testID, testCwd, 4)
	var frames [][]byte
	frames = append(frames, encodeZstdFrame(t, f.headerRaw))
	var rows [][]byte
	for i := 0; i < 7; i++ {
		rows = append(rows, testEvent(i, "user/message"))
	}
	f.rows = rows
	frames = append(frames, encodeZstdFrame(t, bytes.Join(rows[0:3], nil))) // batch 0..2
	frames = append(frames, encodeZstdFrame(t, bytes.Join(rows[3:6], nil))) // batch 3..5
	frames = append(frames, encodeZstdFrame(t, rows[6]))                    // batch 6
	f.writeFrames(frames...)
	before, err := Inspect(f.dir)
	if err != nil || before.Events != 7 || before.Frames != 4 {
		t.Fatalf("fixture inspect: %+v, %v", before, err)
	}
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 4, Yes: true})
	if err != nil {
		t.Fatalf("Vacuum: %v", err)
	}
	if sum.EventsKept != 5 || sum.EventsDropped != 2 || sum.FramesAfter != 2 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	res, err := Inspect(f.dir)
	if err != nil || res.Events != 5 || res.MaxSeq != 4 || res.Frames != 2 {
		t.Fatalf("post inspect: %+v, %v", res, err)
	}
	log, err := LoadLog(f.logPath)
	if err != nil {
		t.Fatalf("LoadLog: %v", err)
	}
	for i := 0; i < 5; i++ {
		if !bytes.Equal(log.Events[i].Raw, rows[i]) {
			t.Fatalf("row %d mismatch", i)
		}
	}
}

func TestVacuumLargeRowsSplitAcrossFrames(t *testing.T) {
	f := newFixtureBase(t, testID, testCwd)
	f.headerRaw = testHeader(testID, testCwd, 4)
	frames := [][]byte{encodeZstdFrame(t, f.headerRaw)}
	big := strings.Repeat("x", 600*1024)
	for i := 0; i < 4; i++ {
		row := []byte(fmt.Sprintf("{\"type\":\"user/message\",\"seq\":%d,\"time\":1,\"data\":{\"blob\":%q}}\n", i, big))
		f.rows = append(f.rows, row)
		frames = append(frames, encodeZstdFrame(t, row))
	}
	f.writeFrames(frames...)
	sum, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 2, Yes: true, NoBackup: true})
	if err != nil {
		t.Fatalf("Vacuum: %v", err)
	}
	// Each ~600 KiB row cannot share a 1 MiB frame with another, so the
	// header plus three rows produce four frames.
	if sum.EventsKept != 3 || sum.FramesAfter != 4 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	res, err := Inspect(f.dir)
	if err != nil || res.Events != 3 || res.Frames != 4 || res.MaxSeq != 2 {
		t.Fatalf("post inspect: %+v, %v", res, err)
	}
}

func TestVacuumRollbackOnPostWriteVerifyFailure(t *testing.T) {
	f := newDefaultFixture(t, 5)
	origVerify := verifyWrittenFile
	verifyWrittenFile = func(path string, spec verifySpec) error {
		return errors.New("injected verification failure")
	}
	t.Cleanup(func() { verifyWrittenFile = origVerify })

	_, err := Vacuum(VacuumOptions{Target: f.dir, KeepThroughSeq: 2, Yes: true})
	if err == nil || !strings.Contains(err.Error(), "original log restored") {
		t.Fatalf("expected rollback error, got %v", err)
	}
	verifyWrittenFile = origVerify

	if !bytes.Equal(f.readLog(), f.original) {
		t.Fatalf("rollback did not restore the exact original bytes")
	}
	if _, err := LoadLog(f.logPath); err != nil {
		t.Fatalf("restored log does not load: %v", err)
	}
	names := dirNames(t, f.dir)
	if ts := tempsIn(names); len(ts) != 0 {
		t.Fatalf("rollback left temp files: %v", ts)
	}
	bs := backupsIn(names)
	if len(bs) != 1 {
		t.Fatalf("expected the backup to survive rollback, got %v", bs)
	}
	b, err := os.ReadFile(filepath.Join(f.dir, bs[0]))
	if err != nil || !bytes.Equal(b, f.original) {
		t.Fatalf("backup content mismatch after rollback: %v", err)
	}
}

func TestVacuumTargetResolution(t *testing.T) {
	t.Run("missing target", func(t *testing.T) {
		if _, err := Vacuum(VacuumOptions{Target: filepath.Join(t.TempDir(), "nope"), KeepThroughSeq: 0, Yes: true}); err == nil {
			t.Fatal("expected missing target error")
		}
	})
	t.Run("empty directory", func(t *testing.T) {
		if _, err := Vacuum(VacuumOptions{Target: t.TempDir(), KeepThroughSeq: 0, Yes: true}); err == nil {
			t.Fatal("expected no-log error")
		}
	})
	t.Run("historical generation only", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "session.v3.jsonl.zstd"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := Vacuum(VacuumOptions{Target: dir, KeepThroughSeq: 0, Yes: true})
		if err == nil || !strings.Contains(err.Error(), "session.v3.jsonl.zstd") {
			t.Fatalf("expected historical generation refusal, got %v", err)
		}
	})
	t.Run("plaintext only", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "session.v4.jsonl"), []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := Vacuum(VacuumOptions{Target: dir, KeepThroughSeq: 0, Yes: true})
		if err == nil || !strings.Contains(err.Error(), "plaintext") {
			t.Fatalf("expected plaintext refusal, got %v", err)
		}
	})
	t.Run("non-canonical file name", func(t *testing.T) {
		f := newDefaultFixture(t, 2)
		other := filepath.Join(f.dir, "copy.jsonl.zstd")
		if err := os.WriteFile(other, f.original, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Vacuum(VacuumOptions{Target: other, KeepThroughSeq: 0, Yes: true}); err == nil {
			t.Fatal("expected non-canonical name refusal")
		}
	})
	t.Run("symlink target refused", func(t *testing.T) {
		f := newDefaultFixture(t, 2)
		link := filepath.Join(t.TempDir(), "linkdir")
		if err := os.Symlink(f.dir, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		if _, err := Vacuum(VacuumOptions{Target: link, KeepThroughSeq: 0, Yes: true}); err == nil {
			t.Fatal("expected symlink refusal")
		}
	})
}

func TestVacuumPathIdentityMismatchRefused(t *testing.T) {
	t.Run("directory does not match header id", func(t *testing.T) {
		f := newDefaultFixture(t, 3)
		wrongDir := filepath.Join(filepath.Dir(f.dir), "some-other-session")
		if err := os.MkdirAll(wrongDir, 0o700); err != nil {
			t.Fatal(err)
		}
		wrongLog := filepath.Join(wrongDir, CanonicalLogFilename)
		if err := os.WriteFile(wrongLog, f.original, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wrongDir, LeaseFilename), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := Vacuum(VacuumOptions{Target: wrongLog, KeepThroughSeq: 1, Yes: true})
		if err == nil || !strings.Contains(err.Error(), "does not match session directory") {
			t.Fatalf("expected path identity refusal, got %v", err)
		}
		if b, _ := os.ReadFile(wrongLog); !bytes.Equal(b, f.original) {
			t.Fatalf("refused run modified the log")
		}
	})
	t.Run("project directory does not match header cwd", func(t *testing.T) {
		f := newDefaultFixture(t, 3)
		encID, _ := encodeSegment(testID)
		wrongDir := filepath.Join(t.TempDir(), "--some-other-project--", encID)
		if err := os.MkdirAll(wrongDir, 0o700); err != nil {
			t.Fatal(err)
		}
		wrongLog := filepath.Join(wrongDir, CanonicalLogFilename)
		if err := os.WriteFile(wrongLog, f.original, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wrongDir, LeaseFilename), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := Vacuum(VacuumOptions{Target: wrongDir, KeepThroughSeq: 1, Yes: true})
		if err == nil || !strings.Contains(err.Error(), "project directory") {
			t.Fatalf("expected project identity refusal, got %v", err)
		}
	})
}

func TestCLI(t *testing.T) {
	t.Run("version and help", func(t *testing.T) {
		var out, errOut bytes.Buffer
		if code := Run([]string{"version"}, strings.NewReader(""), &out, &errOut); code != 0 || !strings.Contains(out.String(), Version) {
			t.Fatalf("version code=%d out=%q err=%q", code, out.String(), errOut.String())
		}
		out.Reset()
		if code := Run([]string{"help"}, strings.NewReader(""), &out, &errOut); code != 0 || !strings.Contains(out.String(), "keep-through-seq") {
			t.Fatalf("help code=%d out=%q", code, out.String())
		}
	})

	t.Run("usage errors exit 2", func(t *testing.T) {
		f := newDefaultFixture(t, 3)
		for _, args := range [][]string{
			{},
			{"bogus"},
			{"vacuum"},
			{"vacuum", f.dir},
			{"vacuum", f.dir, "--keep-through-seq"},
			{"vacuum", f.dir, "--keep-through-seq", "abc"},
			{"vacuum", f.dir, "--keep-through-seq", "-1"},
			{"vacuum", f.dir, "--keep-through-seq", "1", "--unknown"},
			{"vacuum", f.dir, "--keep-through-seq", "1", "--no-backup", "--backup-dir", "/tmp/x"},
			{"vacuum", f.dir, "--keep-through-seq", "1", "--dry-run=1"},
			{"vacuum", f.dir, "extra", "--keep-through-seq", "1"},
			{"inspect"},
			{"inspect", f.dir, "--bogus"},
		} {
			var out, errOut bytes.Buffer
			if code := Run(args, strings.NewReader(""), &out, &errOut); code != 2 {
				t.Fatalf("args %v: exit code %d, want 2 (stderr=%q)", args, code, errOut.String())
			}
		}
	})

	t.Run("vacuum dry-run json summary", func(t *testing.T) {
		f := newDefaultFixture(t, 6)
		var out, errOut bytes.Buffer
		code := Run([]string{"vacuum", f.dir, "--keep-through-seq", "2", "--dry-run", "--json"}, strings.NewReader(""), &out, &errOut)
		if code != 0 {
			t.Fatalf("exit %d stderr=%q", code, errOut.String())
		}
		var sum Summary
		if err := json.Unmarshal(out.Bytes(), &sum); err != nil {
			t.Fatalf("json summary: %v (%q)", err, out.String())
		}
		if !sum.DryRun || sum.Written || sum.EventsKept != 3 || sum.EventsDropped != 3 || sum.KeepThroughSeq != 2 {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		if !bytes.Equal(f.readLog(), f.original) {
			t.Fatalf("dry-run CLI modified log")
		}
	})

	t.Run("vacuum text summary and flags after positional", func(t *testing.T) {
		f := newDefaultFixture(t, 5)
		var out, errOut bytes.Buffer
		code := Run([]string{"vacuum", f.dir, "--keep-through-seq=2", "--yes"}, strings.NewReader(""), &out, &errOut)
		if code != 0 {
			t.Fatalf("exit %d stderr=%q", code, errOut.String())
		}
		for _, want := range []string{"events-kept: 3", "events-dropped: 2", "written: true", "backup: "} {
			if !strings.Contains(out.String(), want) {
				t.Fatalf("summary missing %q:\n%s", want, out.String())
			}
		}
	})

	t.Run("vacuum interactive decline and accept", func(t *testing.T) {
		f := newDefaultFixture(t, 4)
		var out, errOut bytes.Buffer
		code := Run([]string{"vacuum", f.dir, "--keep-through-seq", "1"}, strings.NewReader("n\n"), &out, &errOut)
		if code != 1 || !strings.Contains(errOut.String(), "aborted") {
			t.Fatalf("decline: code=%d stderr=%q", code, errOut.String())
		}
		if !bytes.Equal(f.readLog(), f.original) {
			t.Fatalf("declined CLI modified log")
		}
		out.Reset()
		errOut.Reset()
		code = Run([]string{"vacuum", f.dir, "--keep-through-seq", "1"}, strings.NewReader("yes\n"), &out, &errOut)
		if code != 0 || !strings.Contains(out.String(), "events-kept: 2") {
			t.Fatalf("accept: code=%d out=%q stderr=%q", code, out.String(), errOut.String())
		}
	})

	t.Run("inspect json and text", func(t *testing.T) {
		f := newDefaultFixture(t, 4)
		var out, errOut bytes.Buffer
		if code := Run([]string{"inspect", f.dir, "--json"}, strings.NewReader(""), &out, &errOut); code != 0 {
			t.Fatalf("inspect json code=%d stderr=%q", code, errOut.String())
		}
		var res InspectResult
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("inspect json: %v", err)
		}
		if res.Events != 4 || res.MaxSeq != 3 || res.Frames != 5 || res.SessionID != testID {
			t.Fatalf("unexpected inspect result: %+v", res)
		}
		out.Reset()
		if code := Run([]string{"inspect", f.logPath}, strings.NewReader(""), &out, &errOut); code != 0 {
			t.Fatalf("inspect text code=%d stderr=%q", code, errOut.String())
		}
		for _, want := range []string{"events: 4", "seq-range: 0..3", "frames: 5", "torn-tail: none"} {
			if !strings.Contains(out.String(), want) {
				t.Fatalf("inspect text missing %q:\n%s", want, out.String())
			}
		}
	})

	t.Run("runtime refusal exits 1", func(t *testing.T) {
		f := newDefaultFixture(t, 3)
		var out, errOut bytes.Buffer
		code := Run([]string{"vacuum", f.dir, "--keep-through-seq", "9", "--yes"}, strings.NewReader(""), &out, &errOut)
		if code != 1 || !strings.Contains(errOut.String(), "out of range") {
			t.Fatalf("out of range: code=%d stderr=%q", code, errOut.String())
		}
		out.Reset()
		errOut.Reset()
		code = Run([]string{"vacuum", filepath.Join(t.TempDir(), "missing"), "--keep-through-seq", "0", "--yes"}, strings.NewReader(""), &out, &errOut)
		if code != 1 || errOut.Len() == 0 {
			t.Fatalf("missing target: code=%d stderr=%q", code, errOut.String())
		}
		out.Reset()
		errOut.Reset()
		code = Run([]string{"inspect", filepath.Join(t.TempDir(), "missing")}, strings.NewReader(""), &out, &errOut)
		if code != 1 || errOut.Len() == 0 {
			t.Fatalf("inspect missing: code=%d stderr=%q", code, errOut.String())
		}
	})
}
