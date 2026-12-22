package vacuum

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeTestFile(t *testing.T, path string, data []byte, mtime time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func TestTidyScanMeasuresSessionDirsWithoutFollowingSymlinks(t *testing.T) {
	root := t.TempDir()
	old := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	newer := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	writeTestFile(t, filepath.Join(root, "proj-a", "session-1", "session.v4.jsonl.zstd"), []byte("1234567890"), old)
	writeTestFile(t, filepath.Join(root, "proj-a", "session-1", "session.lock"), []byte(""), newer)
	writeTestFile(t, filepath.Join(root, "proj-b", "session-2", "session.v4.jsonl.zstd"), []byte("12345678901234567890"), newer)
	outside := t.TempDir()
	writeTestFile(t, filepath.Join(outside, "secret.bin"), []byte("should not be counted"), newer)
	if err := os.Symlink(outside, filepath.Join(root, "proj-a", "linked-session")); err != nil {
		t.Fatal(err)
	}

	result, err := TidyScan(root)
	if err != nil {
		t.Fatalf("TidyScan: %v", err)
	}
	if result.Count != 2 {
		t.Fatalf("count = %d, want 2 (%+v)", result.Count, result.Sessions)
	}
	if result.TotalBytes != 30 {
		t.Fatalf("totalBytes = %d, want 30", result.TotalBytes)
	}
	byDir := map[string]TidySessionInfo{}
	for _, info := range result.Sessions {
		byDir[filepath.Base(info.Dir)] = info
	}
	s1 := byDir["session-1"]
	if s1.Bytes != 10 || s1.FileCount != 2 {
		t.Fatalf("session-1 = %+v", s1)
	}
	if s1.LastActivityMs != newer.UnixMilli() {
		t.Fatalf("session-1 lastActivity = %d, want %d", s1.LastActivityMs, newer.UnixMilli())
	}
	s2 := byDir["session-2"]
	if s2.Bytes != 20 || s2.FileCount != 1 || s2.LastActivityMs != newer.UnixMilli() {
		t.Fatalf("session-2 = %+v", s2)
	}
	if _, err := TidyScan(filepath.Join(root, "missing")); err == nil {
		t.Fatal("missing root should fail")
	}
}

func makeTrashEntry(t *testing.T, trashDir, id, sessionID string, trashedAt time.Time, payloadBytes int) string {
	t.Helper()
	dir := filepath.Join(trashDir, id)
	if err := os.MkdirAll(filepath.Join(dir, "session"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "session", "session.v4.jsonl.zstd"), bytes.Repeat([]byte("x"), payloadBytes), 0o644); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{
		"version":      1,
		"id":           id,
		"sessionId":    sessionID,
		"originalPath": filepath.Join("/tmp/sessions/proj", sessionID),
		"trashedAt":    trashedAt.UnixMilli(),
		"bytes":        payloadBytes,
	}
	raw, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestTidyPurgeTrashByAgeKeepsFreshAndInvalidEntries(t *testing.T) {
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	trash := t.TempDir()
	oldDir := makeTrashEntry(t, trash, "old-entry", "session-old", now.Add(-10*24*time.Hour), 100)
	freshDir := makeTrashEntry(t, trash, "fresh-entry", "session-fresh", now.Add(-2*24*time.Hour), 200)
	corruptDir := filepath.Join(trash, "corrupt-entry")
	if err := os.MkdirAll(filepath.Join(corruptDir, "session"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "manifest.json"), []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	days := 7
	result, err := TidyPurgeTrash(TidyPurgeOptions{TrashDir: trash, OlderThanDays: &days, Now: now})
	if err != nil {
		t.Fatalf("TidyPurgeTrash: %v", err)
	}
	if len(result.Purged) != 1 || result.Purged[0].TrashID != "old-entry" {
		t.Fatalf("purged = %+v", result.Purged)
	}
	if result.BytesFreed != 100 {
		t.Fatalf("bytesFreed = %d, want 100", result.BytesFreed)
	}
	if len(result.Kept) != 1 || result.Kept[0].TrashID != "fresh-entry" {
		t.Fatalf("kept = %+v", result.Kept)
	}
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Fatalf("old entry should be removed: %v", err)
	}
	for _, dir := range []string{freshDir, corruptDir} {
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("kept entry missing: %s (%v)", dir, err)
		}
	}
}

func TestTidyPurgeTrashByIDAndDryRun(t *testing.T) {
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	trash := t.TempDir()
	a := makeTrashEntry(t, trash, "entry-a", "session-a", now.Add(-time.Hour), 11)
	b := makeTrashEntry(t, trash, "entry-b", "session-b", now.Add(-time.Hour), 22)

	dry, err := TidyPurgeTrash(TidyPurgeOptions{TrashDir: trash, TrashIDs: []string{"entry-a"}, DryRun: true, Now: now})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if len(dry.Purged) != 1 || dry.Purged[0].TrashID != "entry-a" || dry.BytesFreed != 0 {
		t.Fatalf("dry result = %+v", dry)
	}
	if _, err := os.Stat(a); err != nil {
		t.Fatalf("dry run must not delete entry-a: %v", err)
	}

	real, err := TidyPurgeTrash(TidyPurgeOptions{TrashDir: trash, TrashIDs: []string{"entry-a"}, Now: now})
	if err != nil {
		t.Fatalf("real purge: %v", err)
	}
	if len(real.Purged) != 1 || real.BytesFreed != 11 {
		t.Fatalf("real result = %+v", real)
	}
	if _, err := os.Stat(a); !os.IsNotExist(err) {
		t.Fatalf("entry-a should be removed: %v", err)
	}
	if _, err := os.Stat(b); err != nil {
		t.Fatalf("entry-b should remain: %v", err)
	}
	if _, err := TidyPurgeTrash(TidyPurgeOptions{TrashDir: trash}); err == nil {
		t.Fatal("purge without selector must fail")
	}
}

func TestTidyPurgeTrashCLI(t *testing.T) {
	now := time.Now()
	trash := t.TempDir()
	makeTrashEntry(t, trash, "cli-entry", "session-cli", now.Add(-30*24*time.Hour), 5)
	var out, errOut bytes.Buffer
	code := Run([]string{"tidy-purge-trash", "--trash-dir", trash, "--older-than-days", "7", "--dry-run", "--json"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("exit = %d stderr=%s", code, errOut.String())
	}
	var parsed map[string]any
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("json output: %v\n%s", err, out.String())
	}
	if parsed["mode"] != "older-than-days" || parsed["dryRun"] != true {
		t.Fatalf("output = %s", out.String())
	}
	var scanOut, scanErr bytes.Buffer
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "p", "s", "x"), []byte("abc"), now)
	code = Run([]string{"tidy-scan", root, "--json"}, strings.NewReader(""), &scanOut, &scanErr)
	if code != 0 {
		t.Fatalf("tidy-scan exit = %d stderr=%s", code, scanErr.String())
	}
	if !strings.Contains(scanOut.String(), `"count": 1`) {
		t.Fatalf("scan output = %s", scanOut.String())
	}
}
