package vacuum

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
)

// SupportedFormatVersion is the only physical session format generation this
// build reads and writes. DSH 0.3.0-rc.4 stores it as session.v4.jsonl.zstd.
const SupportedFormatVersion = 4

// CanonicalLogFilename is the current-generation artifact name inside a
// session directory.
const CanonicalLogFilename = "session.v4.jsonl.zstd"

// LeaseFilename is the kernel lock file DSH holds while a write handle is open.
const LeaseFilename = "session.lock"

const maxSafeInteger = int64(1)<<53 - 1

// Header is a validated physical session header line (type "session").
type Header struct {
	// Raw is the exact original header record including its trailing newline.
	Raw []byte
	// Version is the physical format generation (always SupportedFormatVersion).
	Version         int64
	ID              string
	CreatedAt       int64
	Cwd             string
	HasCwd          bool
	ParentSession   string
	HasParent       bool
	IsSeeded        bool
	Origin          string
	HasOrigin       bool
	DelegationDepth int64
	AgentPreset     string
	HasAgentPreset  bool
}

// Line returns the header record without its trailing newline.
func (h Header) Line() []byte {
	return bytes.TrimSuffix(h.Raw, []byte("\n"))
}

// EventRow is one validated physical JSONL event row.
type EventRow struct {
	Seq  int64
	Type string
	// Raw is the exact original JSONL record including its trailing newline.
	Raw []byte
}

var headerRequiredKeys = []string{"type", "version", "id", "createdAt", "isSeeded", "delegationDepth"}

var headerAllowedKeys = map[string]bool{
	"type": true, "version": true, "id": true, "createdAt": true,
	"isSeeded": true, "delegationDepth": true,
	"cwd": true, "parentSession": true, "origin": true, "agentPreset": true,
}

// parseHeaderLine validates one physical header line (without the trailing
// newline) using the same shape rules as the DSH v4 reader.
func parseHeaderLine(line []byte) (Header, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(line, &raw); err != nil {
		return Header{}, fmt.Errorf("header line is not valid JSON: %w", err)
	}
	if raw == nil {
		return Header{}, fmt.Errorf("header line is not a JSON object")
	}

	versionRaw, ok := raw["version"]
	if !ok {
		return Header{}, fmt.Errorf("header line is not a session header: missing version")
	}
	version, err := asInt64(versionRaw)
	if err != nil {
		return Header{}, fmt.Errorf("header version is not a non-negative safe integer")
	}
	if version != SupportedFormatVersion {
		return Header{}, fmt.Errorf("unsupported session format version %d: only v%d is supported", version, SupportedFormatVersion)
	}

	if raw["sandboxMode"] != nil || raw["approvalPolicy"] != nil {
		return Header{}, fmt.Errorf("header uses retired policy baseline fields (sandboxMode/approvalPolicy)")
	}
	for key := range raw {
		if !headerAllowedKeys[key] {
			return Header{}, fmt.Errorf("header line is not a session header: unexpected field %q", key)
		}
	}
	for _, key := range headerRequiredKeys {
		if _, ok := raw[key]; !ok {
			return Header{}, fmt.Errorf("header line is not a session header: missing field %q", key)
		}
	}

	h := Header{Raw: nil, Version: version}

	var typeValue string
	if err := json.Unmarshal(raw["type"], &typeValue); err != nil || typeValue != "session" {
		return Header{}, fmt.Errorf("header line is not a session header: type must be \"session\"")
	}
	if err := json.Unmarshal(raw["id"], &h.ID); err != nil || h.ID == "" {
		return Header{}, fmt.Errorf("header line is not a session header: id must be a non-empty string")
	}
	createdAt, err := asInt64(raw["createdAt"])
	if err != nil || createdAt < 0 || createdAt > maxSafeInteger {
		return Header{}, fmt.Errorf("header line is not a session header: createdAt must be a non-negative safe integer")
	}
	h.CreatedAt = createdAt
	if err := json.Unmarshal(raw["isSeeded"], &h.IsSeeded); err != nil {
		return Header{}, fmt.Errorf("header line is not a session header: isSeeded must be a boolean")
	}
	depth, err := asInt64(raw["delegationDepth"])
	if err != nil || depth < 0 || depth > maxSafeInteger {
		return Header{}, fmt.Errorf("header line is not a session header: delegationDepth must be a non-negative safe integer")
	}
	h.DelegationDepth = depth

	if v, ok := raw["cwd"]; ok {
		if err := json.Unmarshal(v, &h.Cwd); err != nil || !isAbsoluteJSPath(h.Cwd) {
			return Header{}, fmt.Errorf("header line is not a session header: cwd must be an absolute path string")
		}
		h.HasCwd = true
	}
	if v, ok := raw["parentSession"]; ok {
		if err := json.Unmarshal(v, &h.ParentSession); err != nil {
			return Header{}, fmt.Errorf("header line is not a session header: parentSession must be a string")
		}
		h.HasParent = true
	}
	if v, ok := raw["origin"]; ok {
		if err := json.Unmarshal(v, &h.Origin); err != nil {
			return Header{}, fmt.Errorf("header line is not a session header: origin must be a string")
		}
		switch h.Origin {
		case "subagent", "side", "rewind":
		default:
			return Header{}, fmt.Errorf("header line is not a session header: origin must be \"subagent\", \"side\", or \"rewind\"")
		}
		h.HasOrigin = true
	}
	if v, ok := raw["agentPreset"]; ok {
		if err := json.Unmarshal(v, &h.AgentPreset); err != nil {
			return Header{}, fmt.Errorf("header line is not a session header: agentPreset must be a string")
		}
		h.HasAgentPreset = true
	}
	return h, nil
}

// parseEventRow validates the event envelope and returns its seq and type.
// It deliberately does not interpret event-type-specific payloads: kept rows
// are re-emitted byte-for-byte, never re-encoded.
func parseEventRow(line []byte) (seq int64, eventType string, err error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(line, &raw); err != nil {
		return 0, "", fmt.Errorf("not valid JSON: %w", err)
	}
	if raw == nil {
		return 0, "", fmt.Errorf("not a JSON object")
	}
	if v, ok := raw["type"]; !ok {
		return 0, "", fmt.Errorf("missing type")
	} else if err := json.Unmarshal(v, &eventType); err != nil || eventType == "" {
		return 0, "", fmt.Errorf("type must be a non-empty string")
	}
	if v, ok := raw["seq"]; !ok {
		return 0, "", fmt.Errorf("missing seq")
	} else {
		seq, err = asInt64(v)
		if err != nil || seq < 0 || seq > maxSafeInteger {
			return 0, "", fmt.Errorf("seq must be a non-negative safe integer")
		}
	}
	if v, ok := raw["time"]; !ok {
		return 0, "", fmt.Errorf("missing time")
	} else if t, terr := asInt64(v); terr != nil || t > maxSafeInteger || t < -maxSafeInteger {
		return 0, "", fmt.Errorf("time must be a safe integer")
	}
	if _, ok := raw["data"]; !ok {
		return 0, "", fmt.Errorf("missing data")
	}
	if v, ok := raw["ignorable"]; ok {
		var ignorable bool
		if err := json.Unmarshal(v, &ignorable); err != nil || !ignorable {
			return 0, "", fmt.Errorf("ignorable must be true when present")
		}
	}
	return seq, eventType, nil
}

func asInt64(raw json.RawMessage) (int64, error) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return 0, fmt.Errorf("not a number")
	}
	if v, err := strconv.ParseInt(s, 10, 64); err == nil {
		return v, nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
		return 0, fmt.Errorf("not an integer")
	}
	if f < -float64(maxSafeInteger) || f > float64(maxSafeInteger) {
		return 0, fmt.Errorf("not a safe integer")
	}
	return int64(f), nil
}

// isAbsoluteJSPath mirrors Node's path.isAbsolute on POSIX and Windows shapes.
func isAbsoluteJSPath(p string) bool {
	if strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\\`) {
		return true
	}
	if len(p) >= 3 && isASCIIAlpha(p[0]) && p[1] == ':' && (p[2] == '/' || p[2] == '\\') {
		return true
	}
	return false
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func isSafeSegmentCodeUnit(u uint16) bool {
	if u == '~' {
		return false
	}
	return (u >= 'A' && u <= 'Z') || (u >= 'a' && u <= 'z') || (u >= '0' && u <= '9') || u == '.' || u == '_' || u == '-'
}

// encodeSegment is a faithful port of DSH's session-id path encoder: every
// UTF-16 code unit outside [A-Za-z0-9._-] becomes ~XXXX.
func encodeSegment(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("cannot encode an empty path segment")
	}
	if raw == "." {
		return "~002E", nil
	}
	if raw == ".." {
		return "~002E~002E", nil
	}
	var b strings.Builder
	for _, u := range utf16.Encode([]rune(raw)) {
		if isSafeSegmentCodeUnit(u) {
			b.WriteByte(byte(u))
		} else {
			fmt.Fprintf(&b, "~%04X", u)
		}
	}
	return b.String(), nil
}

// projectKey is a faithful port of DSH's project directory key derivation.
func projectKey(cwd string) string {
	var b strings.Builder
	separatorRun := false
	for _, u := range utf16.Encode([]rune(cwd)) {
		switch {
		case u == '/' || u == '\\' || u == ':':
			if !separatorRun {
				b.WriteByte('-')
			}
			separatorRun = true
		case isSafeSegmentCodeUnit(u):
			b.WriteByte(byte(u))
			separatorRun = false
		default:
			fmt.Fprintf(&b, "~%04X", u)
			separatorRun = false
		}
	}
	slug := strings.TrimLeft(b.String(), "-")
	if slug == "" {
		slug = "root"
	}
	if len(slug) > 251 {
		slug = slug[:251]
	}
	return "--" + slug + "--"
}
