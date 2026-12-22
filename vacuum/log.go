package vacuum

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Log is a fully decoded and validated session log snapshot.
type Log struct {
	Path  string
	Bytes []byte
	// Header is the validated first-line session header.
	Header Header
	// Events are validated event rows in file order with contiguous seqs from 0.
	Events []EventRow
	// Frames lists structurally complete Zstandard frames.
	Frames []FrameRange
	// TornStart is the byte offset of an incomplete final frame, or -1.
	TornStart int
}

// LoadLog reads, decompresses and validates one session log file.
func LoadLog(path string) (*Log, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read session log %s: %w", path, err)
	}
	return parseLogBytes(path, data)
}

func parseLogBytes(path string, data []byte) (*Log, error) {
	log := &Log{Path: path, Bytes: data, TornStart: -1}
	if len(data) == 0 {
		return nil, fmt.Errorf("corrupt session log %s: file is empty", path)
	}
	scan, err := scanZstdFrames(data)
	if err != nil {
		return nil, fmt.Errorf("corrupt Zstandard session log %s: %w", path, err)
	}
	if len(scan.Frames) == 0 {
		if scan.TornStart >= 0 {
			return nil, fmt.Errorf("corrupt session log %s: incomplete first Zstandard frame at byte %d", path, scan.TornStart)
		}
		return nil, fmt.Errorf("corrupt session log %s: no Zstandard frames", path)
	}
	log.Frames = scan.Frames
	log.TornStart = scan.TornStart

	dec, err := newZstdDecoder()
	if err != nil {
		return nil, fmt.Errorf("init zstd decoder: %w", err)
	}
	defer dec.Close()

	decode := func(frame FrameRange) ([]byte, error) {
		plain, derr := dec.DecodeAll(data[frame.Start:frame.End], nil)
		if derr != nil {
			return nil, fmt.Errorf("corrupt Zstandard session log %s: frame at byte %d failed validation: %w", path, frame.Start, derr)
		}
		return plain, nil
	}

	headerPlain, err := decode(scan.Frames[0])
	if err != nil {
		return nil, err
	}
	if len(headerPlain) == 0 || bytes.IndexByte(headerPlain, '\n') != len(headerPlain)-1 {
		return nil, fmt.Errorf("corrupt Zstandard session log %s: first frame is not exactly one header line", path)
	}
	header, err := parseHeaderLine(headerPlain[:len(headerPlain)-1])
	if err != nil {
		return nil, fmt.Errorf("corrupt session log %s: %w", path, err)
	}
	header.Raw = append([]byte(nil), headerPlain...)
	log.Header = header

	for _, frame := range scan.Frames[1:] {
		plain, derr := decode(frame)
		if derr != nil {
			return nil, derr
		}
		if len(plain) == 0 {
			continue
		}
		if plain[len(plain)-1] != '\n' {
			return nil, fmt.Errorf("corrupt Zstandard session log %s: complete frame at byte %d contains a torn JSONL record", path, frame.Start)
		}
		for start := 0; start < len(plain); {
			nl := bytes.IndexByte(plain[start:], '\n')
			line := plain[start : start+nl]
			if len(line) == 0 {
				return nil, fmt.Errorf("corrupt session log %s: empty JSONL row in frame at byte %d", path, frame.Start)
			}
			seq, eventType, perr := parseEventRow(line)
			if perr != nil {
				return nil, fmt.Errorf("corrupt session log %s: invalid event row %d (frame at byte %d): %w", path, len(log.Events)+1, frame.Start, perr)
			}
			expected := int64(len(log.Events))
			if seq != expected {
				return nil, fmt.Errorf("corrupt session log %s: non-contiguous seq at row %d: got %d, expected %d", path, len(log.Events)+1, seq, expected)
			}
			raw := make([]byte, 0, len(line)+1)
			raw = append(raw, line...)
			raw = append(raw, '\n')
			log.Events = append(log.Events, EventRow{Seq: seq, Type: eventType, Raw: raw})
			start += nl + 1
		}
	}
	return log, nil
}

var generationNamePattern = regexp.MustCompile(`^session(?:\.v([1-9][0-9]*))?\.jsonl\.zstd$`)

// resolveLogTarget maps a session directory or a canonical log file to the
// absolute log path and its session directory.
func resolveLogTarget(target string) (logPath string, sessionDir string, err error) {
	if target == "" {
		return "", "", fmt.Errorf("target path is empty")
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", "", fmt.Errorf("resolve target %s: %w", target, err)
	}
	info, err := os.Lstat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", "", fmt.Errorf("target does not exist: %s", abs)
		}
		return "", "", fmt.Errorf("stat target %s: %w", abs, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", "", fmt.Errorf("target is a symbolic link, refusing: %s", abs)
	}
	if info.IsDir() {
		return resolveLogInDir(abs)
	}
	if !info.Mode().IsRegular() {
		return "", "", fmt.Errorf("target is not a regular file or directory: %s", abs)
	}
	base := filepath.Base(abs)
	if base != CanonicalLogFilename {
		if m := generationNamePattern.FindStringSubmatch(base); m != nil {
			version := "0"
			if m[1] != "" {
				version = m[1]
			}
			return "", "", fmt.Errorf("unsupported session generation %q (v%s): only current %s is supported; open the session in DSH to migrate it first", base, version, CanonicalLogFilename)
		}
		if strings.HasSuffix(base, ".jsonl") || strings.HasSuffix(base, ".jsonl.zstd") {
			return "", "", fmt.Errorf("unsupported session log name %q: expected canonical %s", base, CanonicalLogFilename)
		}
		return "", "", fmt.Errorf("not a canonical DSH v4 session log name %q: expected %s", base, CanonicalLogFilename)
	}
	return abs, filepath.Dir(abs), nil
}

func resolveLogInDir(dir string) (logPath string, sessionDir string, err error) {
	canonical := filepath.Join(dir, CanonicalLogFilename)
	info, statErr := os.Lstat(canonical)
	if statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", "", fmt.Errorf("%s is a symbolic link, refusing", canonical)
		}
		if !info.Mode().IsRegular() {
			return "", "", fmt.Errorf("%s is not a regular file", canonical)
		}
		return canonical, dir, nil
	}
	if !os.IsNotExist(statErr) {
		return "", "", fmt.Errorf("stat %s: %w", canonical, statErr)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", "", fmt.Errorf("read session directory %s: %w", dir, err)
	}
	var otherGenerations []string
	hasPlaintext := false
	for _, entry := range entries {
		name := entry.Name()
		if name == "session.jsonl" || strings.HasSuffix(name, ".jsonl") {
			hasPlaintext = true
		}
		if strings.HasSuffix(name, ".jsonl.zstd") && name != CanonicalLogFilename {
			otherGenerations = append(otherGenerations, name)
		}
	}
	sort.Strings(otherGenerations)
	if len(otherGenerations) > 0 {
		return "", "", fmt.Errorf("no current %s in %s; found %s — only the current v4 zstd generation is supported (open the session in DSH to migrate it first)", CanonicalLogFilename, dir, strings.Join(otherGenerations, ", "))
	}
	if hasPlaintext {
		return "", "", fmt.Errorf("no %s in %s; plaintext JSONL sessions (compression: none) are not supported by vacuum", CanonicalLogFilename, dir)
	}
	return "", "", fmt.Errorf("no %s found in directory %s", CanonicalLogFilename, dir)
}

// verifyPathIdentity checks that the log's directory names match the header
// id and cwd exactly as DSH's reader requires when it opens the artifact.
func verifyPathIdentity(logPath string, header Header) error {
	encodedID, err := encodeSegment(header.ID)
	if err != nil {
		return fmt.Errorf("header id cannot name a storage path: %w", err)
	}
	sessionDir := filepath.Dir(logPath)
	if got := filepath.Base(sessionDir); got != encodedID {
		return fmt.Errorf("header id %q does not match session directory %q (expected %q); DSH would reject this log at this path", header.ID, got, encodedID)
	}
	expectedProject := "_no-cwd"
	if header.HasCwd {
		expectedProject = projectKey(header.Cwd)
	}
	if got := filepath.Base(filepath.Dir(sessionDir)); got != expectedProject {
		return fmt.Errorf("header cwd/id identify project directory %q, but log lives under %q; DSH would reject this log at this path", expectedProject, got)
	}
	return nil
}
