package main

import (
	"fmt"
	"io"
	"os"

	"golang.org/x/term"
)

// terminalPassword reads a passphrase from the terminal without showing it.
func terminalPassword(w io.Writer, prompt string) (string, error) {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return "", errNoSecret
	}
	fmt.Fprint(w, prompt)
	b, err := term.ReadPassword(fd)
	fmt.Fprintln(w)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
