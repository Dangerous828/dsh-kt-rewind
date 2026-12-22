// Command kt-rewind-vacuum is the offline vacuum tool for DSH v4 session logs.
package main

import (
	"os"

	"kt-rewind/vacuum"
)

func main() {
	os.Exit(vacuum.Run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
