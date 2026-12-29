package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "--workspace-read" || os.Args[1] == "--workspace-apply") {
		if !workspaceRequest(os.Stdin, os.Stdout, os.Args[1] == "--workspace-apply") {
			fmt.Fprintln(os.Stderr, "Workspace read refused")
			os.Exit(126)
		}
		return
	}
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "Tenvyr process launcher:", err)
		os.Exit(126)
	}
}
