package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"
)

const (
	maxFile   = 256 << 10
	maxText   = 8192
	maxOutput = 48 << 10
)

func workspaceRead(in io.Reader, out io.Writer) bool {
	return workspaceRequest(in, out, false)
}

func workspaceRequest(in io.Reader, out io.Writer, write bool) bool {
	b, err := io.ReadAll(io.LimitReader(in, 24577))
	if err != nil || len(b) > 24576 || !utf8.Valid(b) {
		return false
	}
	var req struct {
		Root, Tool string
		Arguments  map[string]json.RawMessage
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF {
		return false
	}
	root := leaseRoot(req.Root)
	if root == nil {
		return false
	}
	defer root.Close()
	args := req.Arguments
	var result any
	if write != (req.Tool == "apply_patch") {
		return false
	}
	switch req.Tool {
	case "apply_patch":
		result = replaceText(root, args)
		if result == nil {
			return false
		}
	case "check_patch":
		var name string
		if len(args) != 1 || json.Unmarshal(args["path"], &name) != nil || !safePath(name) {
			return false
		}
		data, _ := readText(root, name, maxFile)
		if data == nil {
			return false
		}
		failures := 0
		for _, line := range bytes.Split(data, []byte("\n")) {
			line = bytes.TrimSuffix(line, []byte("\r"))
			if len(bytes.TrimRight(line, " \t")) != len(line) {
				failures++
			}
		}
		result = map[string]any{"profile": "trailing-whitespace", "failures": failures, "passed": failures == 0, "sha256": fmt.Sprintf("%x", sha256.Sum256(data))}
	case "search":
		var query string
		if len(args) != 1 || json.Unmarshal(args["query"], &query) != nil || len(query) > 256 || strings.TrimSpace(query) == "" || strings.ContainsAny(query, "\r\n\x00") {
			return false
		}
		result = search(root, query)
	case "read_file", "snapshot":
		var name string
		if json.Unmarshal(args["path"], &name) != nil || !safePath(name) {
			return false
		}
		delete(args, "path")
		start, end := 1, maxFile
		for key, v := range args {
			if req.Tool != "read_file" {
				return false
			}
			var n int
			if json.Unmarshal(v, &n) != nil || n < 1 || n > maxFile {
				return false
			}
			switch key {
			case "startLine":
				start = n
			case "endLine":
				end = n
			default:
				return false
			}
		}
		if start > end {
			return false
		}
		data, _ := readText(root, name, maxFile)
		if data == nil {
			return false
		}
		r := map[string]any{"path": name, "sha256": fmt.Sprintf("%x", sha256.Sum256(data))}
		if req.Tool == "snapshot" {
			if len(data) > maxText {
				return false
			}
			r["text"] = string(data)
		} else {
			lines := strings.SplitAfter(string(data), "\n")
			if lines[len(lines)-1] == "" {
				lines = lines[:len(lines)-1]
			}
			if start > max(1, len(lines)) {
				return false
			}
			last := min(end, len(lines), start+199)
			s := strings.Join(lines[start-1:last], "")
			part := prefix(s, maxText)
			endLine := start - 1 + strings.Count(part, "\n")
			if part != "" && !strings.HasSuffix(part, "\n") {
				endLine++
			}
			r["text"], r["startLine"], r["endLine"] = part, start, endLine
			r["truncated"] = last < min(end, len(lines)) || part != s
		}
		result = r
	default:
		return false
	}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(result) != nil || buf.Len() > maxOutput {
		return false
	}
	n, err := out.Write(buf.Bytes())
	return err == nil && n == buf.Len()
}

var sensitive = regexp.MustCompile("(?i)(^\\.|secret|credential|password|passwd|token|api[-_]?key|private[-_]?key|^id_(rsa|dsa|ed25519|ecdsa)|^node_modules$|^env$|\\.env(\\.|$)|\\.(key|pem|p12|pfx|jks|keystore|kdbx|der|crt|p8|ppk)$)")

func safePath(name string) bool {
	if name == "" || len(name) > 512 || !utf8.ValidString(name) || strings.Count(name, "/") >= 32 || strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false
	}
	for _, p := range strings.Split(name, "/") {
		if p == "" || sensitive.MatchString(p) {
			return false
		}
	}
	return true
}

func openAt(parent *os.File, name string, flags int) *os.File {
	fd, err := syscall.Openat(int(parent.Fd()), name, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	return os.NewFile(uintptr(fd), name)
}

func leaseRoot(name string) *os.File {
	if !path.IsAbs(name) || name == "/" || path.Clean(name) != name {
		return nil
	}
	dir, err := os.Open("/")
	if err != nil {
		return nil
	}
	for _, p := range strings.Split(name[1:], "/") {
		next := openAt(dir, p, syscall.O_DIRECTORY)
		dir.Close()
		if next == nil {
			return nil
		}
		dir = next
	}
	a, err := dir.Stat()
	b, e := os.Stat(".")
	if err != nil || e != nil || !os.SameFile(a, b) {
		dir.Close()
		return nil
	}
	return dir
}

// Pin the inode without opening devices or FIFOs. Reopen only that regular
// inode through procfs, never a second lookup of the checkout filename.
func readText(root *os.File, name string, budget int) ([]byte, int) {
	dir := root
	parts := strings.Split(name, "/")
	for _, p := range parts[:len(parts)-1] {
		dir = openAt(dir, p, syscall.O_DIRECTORY)
		if dir == nil {
			return nil, 0
		}
		defer dir.Close()
	}
	const oPath = 0x200000
	pin := openAt(dir, parts[len(parts)-1], oPath)
	if pin == nil {
		return nil, 0
	}
	defer pin.Close()
	info, err := pin.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Size() > maxFile {
		return nil, 0
	}
	if info.Size() > int64(budget) {
		return nil, budget
	}
	f, err := os.Open(fmt.Sprintf("/proc/self/fd/%d", pin.Fd()))
	if err != nil {
		return nil, 0
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, info.Size()+1))
	after, e := f.Stat()
	if err != nil || e != nil || int64(len(b)) != info.Size() || !os.SameFile(info, after) ||
		after.Sys().(*syscall.Stat_t).Nlink != 1 || !after.ModTime().Equal(info.ModTime()) {
		return nil, len(b)
	}
	binaryControl := func(r rune) bool { return unicode.IsControl(r) && r != '\r' && r != '\n' && r != '\t' }
	if !utf8.Valid(b) || bytes.IndexFunc(b, binaryControl) >= 0 ||
		(bytes.Contains(b, []byte("-----BEGIN ")) && bytes.Contains(b, []byte("PRIVATE KEY-----"))) {
		return nil, len(b)
	}
	return b, len(b)
}

func prefix(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func search(root *os.File, query string) any {
	names := []string{}
	left := 4096
	var walk func(*os.File, string) bool
	walk = func(dir *os.File, base string) bool {
		entries, err := dir.Readdirnames(left + 1)
		if len(entries) > left || (err != nil && err != io.EOF) {
			return false
		}
		left -= len(entries)
		sort.Strings(entries)
		for _, entry := range entries {
			name := base + entry
			if !safePath(name) {
				continue
			}
			sub := openAt(dir, entry, syscall.O_DIRECTORY)
			if sub == nil {
				names = append(names, name)
				continue
			}
			ok := walk(sub, name+"/")
			sub.Close()
			if !ok {
				return false
			}
		}
		return true
	}
	complete := walk(root, "")
	sort.Strings(names)
	matches := []any{}
	budget, space := 8<<20, maxOutput-64
outer:
	for _, name := range names {
		if budget <= 0 {
			complete = false
			break
		}
		data, n := readText(root, name, budget)
		budget -= n
		if budget <= 0 && data == nil {
			complete = false
			break
		}
		for i, line := range strings.Split(string(data), "\n") {
			pos := strings.Index(line, query)
			if pos < 0 {
				continue
			}
			part := prefix(line, 512)
			if pos+len(query) > len(part) {
				part = prefix(line[pos:], 512)
			}
			m := map[string]any{"path": name, "startLine": i + 1, "endLine": i + 1, "text": part, "truncated": len(part) < len(line)}
			encoded, _ := json.Marshal(m)
			space -= len(encoded) + 1
			if len(matches) >= 50 || space < 0 {
				complete = false
				break outer
			}
			matches = append(matches, m)
		}
	}
	return map[string]any{"matches": matches, "truncated": !complete}
}

// Only replace an existing approved file. The checkout lock serializes Tenvyr
// writers. Pin the parent and recheck both the inode and bytes before rename.
func replaceText(root *os.File, args map[string]json.RawMessage) any {
	var name, expected, replacement string
	if len(args) != 3 || json.Unmarshal(args["path"], &name) != nil || !safePath(name) ||
		json.Unmarshal(args["expectedSha256"], &expected) != nil || json.Unmarshal(args["text"], &replacement) != nil ||
		string(args["text"]) == "null" || len(replacement) > maxText ||
		strings.IndexFunc(replacement, func(r rune) bool { return unicode.IsControl(r) && r != '\t' && r != '\n' && r != '\r' }) >= 0 ||
		(strings.Contains(replacement, "-----BEGIN ") && strings.Contains(replacement, "PRIVATE KEY-----")) {
		return nil
	}
	dir := root
	parts := strings.Split(name, "/")
	for _, part := range parts[:len(parts)-1] {
		dir = openAt(dir, part, syscall.O_DIRECTORY)
		if dir == nil {
			return nil
		}
		defer dir.Close()
	}
	base := parts[len(parts)-1]
	fd := int(dir.Fd())
	parent := fmt.Sprintf("/proc/self/fd/%d", fd)
	target := parent + "/" + base
	before, err := os.Lstat(target)
	if err != nil || !before.Mode().IsRegular() || before.Mode().Perm()&0111 != 0 {
		return nil
	}
	matches := func() bool {
		data, _ := readText(dir, base, maxText)
		current, err := os.Lstat(target)
		return data != nil && err == nil && os.SameFile(before, current) && fmt.Sprintf("%x", sha256.Sum256(data)) == expected
	}
	if !matches() {
		return nil
	}
	tmp, err := os.CreateTemp(parent, ".tenvyr-*")
	if err != nil {
		return nil
	}
	defer tmp.Close()
	defer os.Remove(tmp.Name())
	if _, err = tmp.WriteString(replacement); err != nil || tmp.Chmod(before.Mode().Perm()) != nil || tmp.Sync() != nil {
		return nil
	}
	info, err := tmp.Stat()
	now, e := os.Lstat(tmp.Name())
	if err != nil || e != nil || !os.SameFile(info, now) || info.Sys().(*syscall.Stat_t).Nlink != 1 || !matches() ||
		syscall.Renameat(fd, path.Base(tmp.Name()), fd, base) != nil || dir.Sync() != nil {
		return nil
	}
	return map[string]any{"path": name, "applied": true, "beforeSha256": expected, "afterSha256": fmt.Sprintf("%x", sha256.Sum256([]byte(replacement)))}
}
