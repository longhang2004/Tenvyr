package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"os"
	"strings"
	"syscall"
	"testing"
)

func TestWorkspaceRead(t *testing.T) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, outside := t.TempDir(), t.TempDir()
	cwd, err := os.Getwd()
	must(err)
	must(os.Chdir(root))
	t.Cleanup(func() { must(os.Chdir(cwd)) })
	request := func(dir, tool string, args map[string]any) map[string]any {
		t.Helper()
		input, err := json.Marshal(map[string]any{"tool": tool, "root": dir, "arguments": args})
		must(err)
		var out bytes.Buffer
		if !workspaceRead(bytes.NewReader(input), &out) {
			if out.Len() != 0 {
				t.Fatal("refusal emitted output")
			}
			return nil
		}
		if out.Len() > maxOutput {
			t.Fatal("unbounded output")
		}
		var result map[string]any
		must(json.Unmarshal(out.Bytes(), &result))
		return result
	}
	read := func(name string) map[string]any { return request(root, "read_file", map[string]any{"path": name}) }
	write := func(name, text string) { must(os.WriteFile(name, []byte(text), 0600)) }
	must(os.Mkdir("src", 0700))
	write("src/a", "first\nx.*\n")
	write("z", "x.*\n")
	write(outside+"/a", "x.* leak")
	must(os.Symlink(outside, "escape"))
	must(os.Symlink(outside+"/a", "link"))
	must(os.Symlink(root, outside+"/root"))
	must(os.Link(outside+"/a", "hard"))
	must(syscall.Mkfifo("pipe", 0600))
	write("big", strings.Repeat("x", maxFile+1))
	write("binary", "x.*\x00")
	write("bad", "x.*\xff")
	write("cert", string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: []byte("fixture")})))
	for _, name := range []string{".env", "credentials.json", "test.pem", "secret.txt", "id_rsa", "foo.env.local"} {
		write(name, "x.* leak")
		if read(name) != nil {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"../a", "/etc/passwd", "./z", "src//a", "src/../z", "escape/a", "link", "hard", "pipe", "big", "binary", "bad", "cert", "src"} {
		if read(name) != nil {
			t.Fatal(name)
		}
	}
	for _, dir := range []string{outside, outside + "/root", root + "/.", ".", "/"} {
		if request(dir, "snapshot", map[string]any{"path": "z"}) != nil {
			t.Fatal(dir)
		}
	}
	args := map[string]any{"path": "src/a", "startLine": 2}
	r := request(root, "read_file", args)
	snapshot := request(root, "snapshot", map[string]any{"path": "src/a"})
	if r["text"] != "x.*\n" || snapshot["text"] != "first\nx.*\n" || r["sha256"] != snapshot["sha256"] {
		t.Fatal(r)
	}
	args["extra"] = 1
	if request(root, "read_file", args) != nil {
		t.Fatal("extra argument")
	}
	find := func() map[string]any { return request(root, "search", map[string]any{"query": "x.*"}) }
	matches := find()["matches"].([]any)
	if len(matches) != 2 || matches[0].(map[string]any)["path"] != "src/a" || matches[1].(map[string]any)["path"] != "z" {
		t.Fatal(matches)
	}
	write("long", strings.Repeat("<", 8192)+"π")
	if read("long")["truncated"] != true || request(root, "snapshot", map[string]any{"path": "long"}) != nil {
		t.Fatal("byte bound")
	}
	write("lines", strings.Repeat("x.*\n", 201))
	if read("lines")["endLine"] != float64(200) || find()["truncated"] != true {
		t.Fatal("line bound")
	}

	// Alternate an ordinary directory and a symlink to a different checkout.
	write(outside+"/swap", "outside")
	write("src/swap", "inside")
	done := make(chan error, 1)
	go func() {
		for i := 0; i < 100; i++ {
			for _, err := range []error{os.Rename("src", "saved"), os.Symlink(outside, "src"), os.Remove("src"), os.Rename("saved", "src")} {
				if err != nil {
					done <- fmt.Errorf("swap: %w", err)
					return
				}
			}
		}
		done <- nil
	}()
	for i := 0; i < 200; i++ {
		if r := read("src/swap"); r != nil && r["text"] != "inside" {
			t.Fatal("escaped checkout")
		}
	}
	must(<-done)
}

func TestApprovedReplacement(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir() + "/other"
	if err := os.WriteFile(outside, []byte("alpha"), 0600); err != nil {
		t.Fatal(err)
	}
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	defer os.Chdir(old)
	if err := os.WriteFile("file", []byte("alpha"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, "link"); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside, "hard"); err != nil {
		t.Fatal(err)
	}
	request := func(name string, write bool) bool {
		args := map[string]string{"path": name, "text": "beta", "expectedSha256": fmt.Sprintf("%x", sha256.Sum256([]byte("alpha")))}
		input, _ := json.Marshal(map[string]any{"root": root, "tool": "apply_patch", "arguments": args})
		return workspaceRequest(bytes.NewReader(input), &bytes.Buffer{}, write)
	}
	if request("file", false) || request("link", true) || request("hard", true) || request("../other", true) || !request("file", true) || request("file", true) {
		t.Fatal("unsafe or duplicate write")
	}
	for name, want := range map[string]string{outside: "alpha", "file": "beta"} {
		got, err := os.ReadFile(name)
		if err != nil || string(got) != want {
			t.Fatalf("unexpected content in %s", name)
		}
	}
}
