package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"questlog/backend/internal/storage"
)

func main() {
	source := flag.String("source", "", "existing SQLite database or snapshot")
	output := flag.String("output", "", "new output path; never overwrites")
	flag.Parse()
	if *source == "" || *output == "" || flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "Usage: questlog-backup -source existing.db -output new.db")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if err := storage.SnapshotFile(ctx, *source, *output); err != nil {
		fmt.Fprintln(os.Stderr, "Snapshot failed; source retained, output never overwritten.")
		os.Exit(1)
	}
	fmt.Println("Snapshot complete. Store privately; restore uses a new path and an explicit API restart.")
}
