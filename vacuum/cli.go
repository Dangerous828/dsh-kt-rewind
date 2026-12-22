package vacuum

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// Version is the CLI version string.
const Version = "0.1.0"

type usageError struct{ msg string }

func (e *usageError) Error() string { return e.msg }

func usageErr(format string, args ...any) error {
	return &usageError{msg: fmt.Sprintf(format, args...)}
}

const usageText = `kt-rewind-vacuum — offline vacuum for DSH v4 session logs

Usage:
  kt-rewind-vacuum vacuum <session-dir-or-logfile> --keep-through-seq N [flags]
  kt-rewind-vacuum inspect <session-dir-or-logfile> [--json]
  kt-rewind-vacuum tidy-scan <sessions-root> [--json]
  kt-rewind-vacuum tidy-purge-trash --trash-dir DIR (--older-than-days N | --trash-id ID...) [--dry-run] [--json]
  kt-rewind-vacuum version | help

vacuum flags:
  --keep-through-seq N   Keep events with seq <= N (N>=1 keeps seq 0..N);
                         N=0 keeps only the header. Must not exceed max seq.
  --dry-run              Report the plan; write nothing
  --no-backup            Do not create a backup before rewriting
  --backup-dir DIR       Write the backup into DIR (default: session directory)
  --yes, -y              Skip the interactive confirmation prompt
  --json                 Print the summary as JSON

inspect flags:
  --json                 Print the statistics as JSON

tidy-scan:
  Measures every session directory under <sessions-root>/<project>/<session>
  (bytes, file count, latest mtime). Symlinks are never followed.

tidy-purge-trash flags:
  --trash-dir DIR        Trash root created by KT Rewind
  --older-than-days N    Purge entries whose manifest trashedAt is at least N days old
  --trash-id ID          Purge this entry id (repeatable); mutually exclusive with --older-than-days
  --dry-run              Report what would be purged; delete nothing
  --json                 Print the result as JSON

The target is a session directory containing session.v4.jsonl.zstd, or that
file itself. vacuum refuses while session.lock is held (DSH still has the
session open), when the file is missing, when --keep-through-seq exceeds the
log's max seq, or when the log is corrupt or has a torn Zstandard tail.
`

// Run executes the CLI with the given arguments and streams, returning the
// process exit code (0 ok, 1 refusal/runtime failure, 2 usage error).
func Run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "vacuum":
		return runVacuumCLI(args[1:], stdin, stdout, stderr)
	case "inspect":
		return runInspectCLI(args[1:], stdout, stderr)
	case "tidy-scan":
		return runTidyScanCLI(args[1:], stdout, stderr)
	case "tidy-purge-trash":
		return runTidyPurgeTrashCLI(args[1:], stdout, stderr)
	case "version", "--version", "-version":
		fmt.Fprintf(stdout, "kt-rewind-vacuum %s\n", Version)
		return 0
	case "help", "--help", "-h":
		fmt.Fprint(stdout, usageText)
		return 0
	default:
		fmt.Fprintf(stderr, "error: unknown subcommand %q\n\n", args[0])
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

type vacuumFlags struct {
	target    string
	keep      int64
	keepSet   bool
	dryRun    bool
	noBackup  bool
	yes       bool
	jsonOut   bool
	backupDir string
	help      bool
}

func parseVacuumArgs(args []string) (*vacuumFlags, error) {
	f := &vacuumFlags{}
	var positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "--") {
			name, val, hasVal := strings.Cut(a, "=")
			nextValue := func(flag string) (string, error) {
				if hasVal {
					return val, nil
				}
				i++
				if i >= len(args) {
					return "", usageErr("%s requires a value", flag)
				}
				return args[i], nil
			}
			switch name {
			case "--keep-through-seq":
				v, err := nextValue(name)
				if err != nil {
					return nil, err
				}
				n, perr := strconv.ParseInt(v, 10, 64)
				if perr != nil {
					return nil, usageErr("invalid --keep-through-seq value %q: must be an integer >= 0", v)
				}
				f.keep = n
				f.keepSet = true
			case "--backup-dir":
				v, err := nextValue(name)
				if err != nil {
					return nil, err
				}
				if v == "" {
					return nil, usageErr("--backup-dir must not be empty")
				}
				f.backupDir = v
			case "--dry-run", "--no-backup", "--yes", "--json", "--help":
				if hasVal {
					return nil, usageErr("%s does not take a value", name)
				}
				switch name {
				case "--dry-run":
					f.dryRun = true
				case "--no-backup":
					f.noBackup = true
				case "--yes":
					f.yes = true
				case "--json":
					f.jsonOut = true
				case "--help":
					f.help = true
				}
			default:
				return nil, usageErr("unknown flag %s", a)
			}
			continue
		}
		if strings.HasPrefix(a, "-") && a != "-" {
			switch a {
			case "-y":
				f.yes = true
			case "-h":
				f.help = true
			default:
				return nil, usageErr("unknown flag %s", a)
			}
			continue
		}
		positional = append(positional, a)
	}
	if f.help {
		return f, nil
	}
	if len(positional) != 1 {
		return nil, usageErr("vacuum requires exactly one <session-dir-or-logfile> argument, got %d", len(positional))
	}
	f.target = positional[0]
	if !f.keepSet {
		return nil, usageErr("vacuum requires --keep-through-seq N")
	}
	if f.keep < 0 {
		return nil, usageErr("--keep-through-seq must be >= 0, got %d", f.keep)
	}
	if f.noBackup && f.backupDir != "" {
		return nil, usageErr("--backup-dir cannot be combined with --no-backup")
	}
	return f, nil
}

func runVacuumCLI(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	f, err := parseVacuumArgs(args)
	if err != nil {
		var ue *usageError
		if errors.As(err, &ue) {
			fmt.Fprintf(stderr, "error: %s\n\nRun 'kt-rewind-vacuum help' for usage.\n", ue.msg)
			return 2
		}
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 2
	}
	if f.help {
		fmt.Fprint(stdout, usageText)
		return 0
	}
	summary, err := Vacuum(VacuumOptions{
		Target:         f.target,
		KeepThroughSeq: f.keep,
		DryRun:         f.dryRun,
		NoBackup:       f.noBackup,
		BackupDir:      f.backupDir,
		Yes:            f.yes,
		Stdin:          stdin,
		Stderr:         stderr,
	})
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	if f.jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(summary); err != nil {
			fmt.Fprintf(stderr, "error: encode summary: %v\n", err)
			return 1
		}
		return 0
	}
	status := "ok"
	switch {
	case summary.DryRun:
		status = "ok (dry-run)"
	case summary.Noop:
		status = "ok (noop: nothing to drop)"
	}
	backup := summary.BackupPath
	if backup == "" {
		backup = "(none)"
	}
	fmt.Fprintf(stdout, "status: %s\n", status)
	fmt.Fprintf(stdout, "log: %s\n", summary.LogPath)
	fmt.Fprintf(stdout, "session-id: %s\n", summary.SessionID)
	fmt.Fprintf(stdout, "format-version: %d\n", summary.FormatVersion)
	fmt.Fprintf(stdout, "keep-through-seq: %d\n", summary.KeepThroughSeq)
	fmt.Fprintf(stdout, "events-total: %d\n", summary.EventsTotal)
	fmt.Fprintf(stdout, "events-kept: %d\n", summary.EventsKept)
	fmt.Fprintf(stdout, "events-dropped: %d\n", summary.EventsDropped)
	fmt.Fprintf(stdout, "max-seq-before: %d\n", summary.MaxSeqBefore)
	fmt.Fprintf(stdout, "max-seq-after: %d\n", summary.MaxSeqAfter)
	fmt.Fprintf(stdout, "frames-before: %d\n", summary.FramesBefore)
	fmt.Fprintf(stdout, "frames-after: %d\n", summary.FramesAfter)
	fmt.Fprintf(stdout, "bytes-before: %d\n", summary.BytesBefore)
	fmt.Fprintf(stdout, "bytes-after: %d\n", summary.BytesAfter)
	fmt.Fprintf(stdout, "backup: %s\n", backup)
	fmt.Fprintf(stdout, "written: %t\n", summary.Written)
	return 0
}

func runInspectCLI(args []string, stdout, stderr io.Writer) int {
	jsonOut := false
	help := false
	var positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		switch a {
		case "--json":
			jsonOut = true
		case "--help", "-h":
			help = true
		default:
			if strings.HasPrefix(a, "-") && a != "-" {
				fmt.Fprintf(stderr, "error: unknown flag %s\n\nRun 'kt-rewind-vacuum help' for usage.\n", a)
				return 2
			}
			positional = append(positional, a)
		}
	}
	if help {
		fmt.Fprint(stdout, usageText)
		return 0
	}
	if len(positional) != 1 {
		fmt.Fprintf(stderr, "error: inspect requires exactly one <session-dir-or-logfile> argument, got %d\n\nRun 'kt-rewind-vacuum help' for usage.\n", len(positional))
		return 2
	}
	res, err := Inspect(positional[0])
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	if jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(res); err != nil {
			fmt.Fprintf(stderr, "error: encode result: %v\n", err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(stdout, "log: %s\n", res.Path)
	fmt.Fprintf(stdout, "session-id: %s\n", res.SessionID)
	fmt.Fprintf(stdout, "format-version: %d\n", res.FormatVersion)
	fmt.Fprintf(stdout, "header: %s\n", res.HeaderLine)
	fmt.Fprintf(stdout, "events: %d\n", res.Events)
	if res.Events == 0 {
		fmt.Fprintf(stdout, "seq-range: (none)\n")
	} else {
		fmt.Fprintf(stdout, "seq-range: %d..%d\n", res.MinSeq, res.MaxSeq)
	}
	fmt.Fprintf(stdout, "frames: %d\n", res.Frames)
	if res.HasTornTail {
		fmt.Fprintf(stdout, "torn-tail: byte %d\n", res.TornTail)
	} else {
		fmt.Fprintf(stdout, "torn-tail: none\n")
	}
	fmt.Fprintf(stdout, "bytes: %d\n", res.Bytes)
	return 0
}

func runTidyScanCLI(args []string, stdout, stderr io.Writer) int {
	jsonOut := false
	help := false
	var positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		switch a {
		case "--json":
			jsonOut = true
		case "--help", "-h":
			help = true
		default:
			if strings.HasPrefix(a, "-") && a != "-" {
				fmt.Fprintf(stderr, "error: unknown flag %s\n\nRun 'kt-rewind-vacuum help' for usage.\n", a)
				return 2
			}
			positional = append(positional, a)
		}
	}
	if help {
		fmt.Fprint(stdout, usageText)
		return 0
	}
	if len(positional) != 1 {
		fmt.Fprintf(stderr, "error: tidy-scan requires exactly one <sessions-root> argument, got %d\n\nRun 'kt-rewind-vacuum help' for usage.\n", len(positional))
		return 2
	}
	result, err := TidyScan(positional[0])
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	if jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(result); err != nil {
			fmt.Fprintf(stderr, "error: encode result: %v\n", err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(stdout, "root: %s\n", result.Root)
	fmt.Fprintf(stdout, "sessions: %d\n", result.Count)
	fmt.Fprintf(stdout, "total-bytes: %d\n", result.TotalBytes)
	for _, item := range result.Sessions {
		fmt.Fprintf(stdout, "%s\t%d\t%d\t%d\n", item.Dir, item.Bytes, item.FileCount, item.LastActivityMs)
	}
	return 0
}

func runTidyPurgeTrashCLI(args []string, stdout, stderr io.Writer) int {
	opts := TidyPurgeOptions{}
	jsonOut := false
	help := false
	olderThanSet := false
	trashIDsSet := false
	valueFor := func(name string, i *int, hasVal bool, val string) (string, error) {
		if hasVal {
			return val, nil
		}
		*i++
		if *i >= len(args) {
			return "", fmt.Errorf("%s requires a value", name)
		}
		return args[*i], nil
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		if !strings.HasPrefix(a, "-") || a == "-" {
			fmt.Fprintf(stderr, "error: unexpected positional argument %s\n\nRun 'kt-rewind-vacuum help' for usage.\n", a)
			return 2
		}
		name, val, hasVal := strings.Cut(a, "=")
		switch name {
		case "--trash-dir":
			v, err := valueFor(name, &i, hasVal, val)
			if err != nil {
				fmt.Fprintf(stderr, "error: %v\n", err)
				return 2
			}
			if v == "" {
				fmt.Fprintf(stderr, "error: --trash-dir must not be empty\n")
				return 2
			}
			opts.TrashDir = v
		case "--older-than-days":
			v, err := valueFor(name, &i, hasVal, val)
			if err != nil {
				fmt.Fprintf(stderr, "error: %v\n", err)
				return 2
			}
			n, perr := strconv.Atoi(v)
			if perr != nil || n < 0 {
				fmt.Fprintf(stderr, "error: invalid --older-than-days value %q: must be an integer >= 0\n", v)
				return 2
			}
			opts.OlderThanDays = &n
			olderThanSet = true
		case "--trash-id":
			v, err := valueFor(name, &i, hasVal, val)
			if err != nil {
				fmt.Fprintf(stderr, "error: %v\n", err)
				return 2
			}
			for _, id := range strings.Split(v, ",") {
				if id == "" {
					fmt.Fprintf(stderr, "error: --trash-id must not be empty\n")
					return 2
				}
				opts.TrashIDs = append(opts.TrashIDs, id)
			}
			trashIDsSet = true
		case "--dry-run":
			if hasVal {
				fmt.Fprintf(stderr, "error: --dry-run does not take a value\n")
				return 2
			}
			opts.DryRun = true
		case "--json":
			if hasVal {
				fmt.Fprintf(stderr, "error: --json does not take a value\n")
				return 2
			}
			jsonOut = true
		case "--help", "-h":
			help = true
		default:
			fmt.Fprintf(stderr, "error: unknown flag %s\n\nRun 'kt-rewind-vacuum help' for usage.\n", a)
			return 2
		}
	}
	if help {
		fmt.Fprint(stdout, usageText)
		return 0
	}
	if opts.TrashDir == "" {
		fmt.Fprintf(stderr, "error: tidy-purge-trash requires --trash-dir DIR\n\nRun 'kt-rewind-vacuum help' for usage.\n")
		return 2
	}
	if olderThanSet == trashIDsSet {
		fmt.Fprintf(stderr, "error: tidy-purge-trash requires exactly one of --older-than-days or --trash-id\n\nRun 'kt-rewind-vacuum help' for usage.\n")
		return 2
	}
	result, err := TidyPurgeTrash(opts)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	if jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(result); err != nil {
			fmt.Fprintf(stderr, "error: encode result: %v\n", err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(stdout, "trash-dir: %s\n", result.TrashDir)
	fmt.Fprintf(stdout, "mode: %s\n", result.Mode)
	fmt.Fprintf(stdout, "dry-run: %t\n", result.DryRun)
	fmt.Fprintf(stdout, "purged: %d\n", len(result.Purged))
	fmt.Fprintf(stdout, "kept: %d\n", len(result.Kept))
	fmt.Fprintf(stdout, "bytes-freed: %d\n", result.BytesFreed)
	for _, item := range result.Purged {
		fmt.Fprintf(stdout, "purged-entry: %s %s %d\n", item.TrashID, item.SessionID, item.Bytes)
	}
	return 0
}
