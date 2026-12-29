//go:build !linux

package main

import "io"

func workspaceRequest(io.Reader, io.Writer, bool) bool { return false }
