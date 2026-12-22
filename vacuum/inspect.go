package vacuum

import (
	"fmt"
	"os"
	"path/filepath"
)

// InspectResult is the read-only statistical view of one session log.
type InspectResult struct {
	Path          string `json:"path"`
	SessionID     string `json:"session_id"`
	FormatVersion int64  `json:"format_version"`
	HeaderLine    string `json:"header_line"`
	Events        int    `json:"events"`
	MinSeq        int64  `json:"min_seq"`
	MaxSeq        int64  `json:"max_seq"`
	Frames        int    `json:"frames"`
	TornTail      int64  `json:"torn_tail"` // byte offset, -1 when none
	HasTornTail   bool   `json:"has_torn_tail"`
	Bytes         int64  `json:"bytes"`
}

// Inspect decodes and validates a session log without writing anything.
func Inspect(target string) (*InspectResult, error) {
	path, err := resolveInspectTarget(target)
	if err != nil {
		return nil, err
	}
	log, err := LoadLog(path)
	if err != nil {
		return nil, err
	}
	res := &InspectResult{
		Path:          path,
		SessionID:     log.Header.ID,
		FormatVersion: log.Header.Version,
		HeaderLine:    string(log.Header.Line()),
		Events:        len(log.Events),
		MinSeq:        -1,
		MaxSeq:        -1,
		Frames:        len(log.Frames),
		TornTail:      int64(log.TornStart),
		HasTornTail:   log.TornStart >= 0,
		Bytes:         int64(len(log.Bytes)),
	}
	if len(log.Events) > 0 {
		res.MinSeq = log.Events[0].Seq
		res.MaxSeq = log.Events[len(log.Events)-1].Seq
	}
	return res, nil
}

func resolveInspectTarget(target string) (string, error) {
	if target == "" {
		return "", fmt.Errorf("target path is empty")
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", fmt.Errorf("resolve target %s: %w", target, err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("target does not exist: %s", abs)
		}
		return "", fmt.Errorf("stat target %s: %w", abs, err)
	}
	if info.IsDir() {
		logPath, _, err := resolveLogInDir(abs)
		if err != nil {
			return "", err
		}
		return logPath, nil
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("target is not a regular file or directory: %s", abs)
	}
	return abs, nil
}
