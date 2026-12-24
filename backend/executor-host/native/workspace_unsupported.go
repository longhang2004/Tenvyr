//go:build !linux

package main

import "io"

func workspaceRead(io.Reader, io.Writer) bool { return false }
