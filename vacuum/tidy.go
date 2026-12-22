package vacuum

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// TidySessionInfo is one session directory measured by tidy-scan.
type TidySessionInfo struct {
	Dir            string `json:"dir"`
	Bytes          int64  `json:"bytes"`
	FileCount      int    `json:"fileCount"`
	LastActivityMs int64  `json:"lastActivityMs"`
}

// TidyScanResult is the output of TidyScan.
type TidyScanResult struct {
	Root       string            `json:"root"`
	Count      int               `json:"count"`
	TotalBytes int64             `json:"totalBytes"`
	Sessions   []TidySessionInfo `json:"sessions"`
}

// TidyScan measures every session directory under a sessions root laid out as
// <root>/<project-dir>/<session-dir>. Symlinks are never followed.
func TidyScan(root string) (TidyScanResult, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return TidyScanResult{}, fmt.Errorf("resolve sessions root: %w", err)
	}
	rootInfo, err := os.Lstat(absRoot)
	if err != nil {
		return TidyScanResult{}, fmt.Errorf("sessions root: %w", err)
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return TidyScanResult{}, fmt.Errorf("sessions root is not a plain directory: %s", absRoot)
	}
	projects, err := os.ReadDir(absRoot)
	if err != nil {
		return TidyScanResult{}, fmt.Errorf("read sessions root: %w", err)
	}
	result := TidyScanResult{Root: absRoot, Sessions: []TidySessionInfo{}}
	for _, project := range projects {
		if !project.IsDir() || project.Type()&os.ModeSymlink != 0 {
			continue
		}
		projectDir := filepath.Join(absRoot, project.Name())
		sessionEntries, readErr := os.ReadDir(projectDir)
		if readErr != nil {
			continue
		}
		for _, session := range sessionEntries {
			if !session.IsDir() || session.Type()&os.ModeSymlink != 0 {
				continue
			}
			sessionDir := filepath.Join(projectDir, session.Name())
			info, err := measureTidyDir(sessionDir)
			if err != nil {
				continue
			}
			result.Sessions = append(result.Sessions, info)
			result.Count++
			result.TotalBytes += info.Bytes
		}
	}
	sort.Slice(result.Sessions, func(i, j int) bool {
		return result.Sessions[i].Dir < result.Sessions[j].Dir
	})
	return result, nil
}

func measureTidyDir(dir string) (TidySessionInfo, error) {
	stat, err := os.Lstat(dir)
	if err != nil {
		return TidySessionInfo{}, err
	}
	if stat.Mode()&os.ModeSymlink != 0 || !stat.IsDir() {
		return TidySessionInfo{}, fmt.Errorf("not a plain directory: %s", dir)
	}
	info := TidySessionInfo{Dir: dir}
	err = filepath.WalkDir(dir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == dir {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		fi, err := d.Info()
		if err != nil || !fi.Mode().IsRegular() {
			return nil
		}
		info.Bytes += fi.Size()
		info.FileCount++
		if ms := fi.ModTime().UnixMilli(); ms > info.LastActivityMs {
			info.LastActivityMs = ms
		}
		return nil
	})
	return info, err
}

// TidyPurgeOptions selects which trash entries TidyPurgeTrash removes.
type TidyPurgeOptions struct {
	TrashDir      string
	OlderThanDays *int
	TrashIDs      []string
	DryRun        bool
	Now           time.Time
}

// TidyTrashEntry is one trash entry observed by TidyPurgeTrash.
type TidyTrashEntry struct {
	TrashID     string `json:"trashId"`
	SessionID   string `json:"sessionId"`
	TrashedAtMs int64  `json:"trashedAt"`
	Bytes       int64  `json:"bytes"`
	Dir         string `json:"-"`
}

// TidyPurgeResult is the output of TidyPurgeTrash.
type TidyPurgeResult struct {
	TrashDir      string           `json:"trashDir"`
	Mode          string           `json:"mode"`
	OlderThanDays *int             `json:"olderThanDays,omitempty"`
	TrashIDs      []string         `json:"trashIds,omitempty"`
	DryRun        bool             `json:"dryRun"`
	Purged        []TidyTrashEntry `json:"purged"`
	Kept          []TidyTrashEntry `json:"kept"`
	BytesFreed    int64            `json:"bytesFreed"`
}

type trashManifest struct {
	Version      int    `json:"version"`
	ID           string `json:"id"`
	SessionID    string `json:"sessionId"`
	TrashedAt    int64  `json:"trashedAt"`
	Bytes        int64  `json:"bytes"`
	OriginalPath string `json:"originalPath"`
}

// TidyPurgeTrash removes selected trash entry directories after validating
// their manifests. A symlinked entry or manifest is never followed.
func TidyPurgeTrash(opts TidyPurgeOptions) (TidyPurgeResult, error) {
	absTrash, err := filepath.Abs(opts.TrashDir)
	if err != nil {
		return TidyPurgeResult{}, fmt.Errorf("resolve trash dir: %w", err)
	}
	trashInfo, err := os.Lstat(absTrash)
	if err != nil {
		return TidyPurgeResult{}, fmt.Errorf("trash dir: %w", err)
	}
	if trashInfo.Mode()&os.ModeSymlink != 0 || !trashInfo.IsDir() {
		return TidyPurgeResult{}, fmt.Errorf("trash dir is not a plain directory: %s", absTrash)
	}
	if opts.OlderThanDays == nil && len(opts.TrashIDs) == 0 {
		return TidyPurgeResult{}, fmt.Errorf("tidy-purge-trash requires --older-than-days N or --trash-id ID")
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	result := TidyPurgeResult{
		TrashDir:      absTrash,
		DryRun:        opts.DryRun,
		OlderThanDays: opts.OlderThanDays,
		TrashIDs:      append([]string(nil), opts.TrashIDs...),
		Purged:        []TidyTrashEntry{},
		Kept:          []TidyTrashEntry{},
	}
	if opts.OlderThanDays != nil {
		if *opts.OlderThanDays < 0 {
			return TidyPurgeResult{}, fmt.Errorf("--older-than-days must be >= 0")
		}
		result.Mode = "older-than-days"
	} else {
		result.Mode = "trash-ids"
	}
	wanted := map[string]bool{}
	for _, id := range opts.TrashIDs {
		if id == "" || id == "." || id == ".." || strings.ContainsAny(id, `/\`) {
			return TidyPurgeResult{}, fmt.Errorf("invalid trash id: %q", id)
		}
		wanted[id] = true
	}
	entries, err := os.ReadDir(absTrash)
	if err != nil {
		return TidyPurgeResult{}, fmt.Errorf("read trash dir: %w", err)
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		entryDir := filepath.Join(absTrash, entry.Name())
		manifest, ok := readTrashManifest(entryDir, entry.Name())
		if !ok {
			continue
		}
		item := TidyTrashEntry{
			TrashID:     entry.Name(),
			SessionID:   manifest.SessionID,
			TrashedAtMs: manifest.TrashedAt,
			Bytes:       manifest.Bytes,
			Dir:         entryDir,
		}
		selected := false
		if len(wanted) > 0 {
			selected = wanted[entry.Name()]
		} else if opts.OlderThanDays != nil {
			ageMs := now.UnixMilli() - manifest.TrashedAt
			selected = ageMs >= int64(*opts.OlderThanDays)*86_400_000
		}
		if !selected {
			result.Kept = append(result.Kept, item)
			continue
		}
		entryInfo, statErr := os.Lstat(entryDir)
		if statErr != nil || entryInfo.Mode()&os.ModeSymlink != 0 || !entryInfo.IsDir() {
			result.Kept = append(result.Kept, item)
			continue
		}
		if !opts.DryRun {
			if removeErr := os.RemoveAll(entryDir); removeErr != nil {
				return TidyPurgeResult{}, fmt.Errorf("remove trash entry %s: %w", entry.Name(), removeErr)
			}
			result.BytesFreed += manifest.Bytes
		}
		result.Purged = append(result.Purged, item)
	}
	sort.Slice(result.Purged, func(i, j int) bool { return result.Purged[i].TrashID < result.Purged[j].TrashID })
	sort.Slice(result.Kept, func(i, j int) bool { return result.Kept[i].TrashID < result.Kept[j].TrashID })
	return result, nil
}

func readTrashManifest(entryDir, expectedName string) (trashManifest, bool) {
	path := filepath.Join(entryDir, "manifest.json")
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return trashManifest{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return trashManifest{}, false
	}
	var manifest trashManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return trashManifest{}, false
	}
	if manifest.Version != 1 || manifest.ID != expectedName || manifest.SessionID == "" {
		return trashManifest{}, false
	}
	return manifest, true
}
