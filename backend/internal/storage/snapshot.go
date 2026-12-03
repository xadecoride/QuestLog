package storage

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
)

// SnapshotFile also implements new-path restore. Source is opened read-only;
// VACUUM INTO uses a consistent SQLite snapshot including committed WAL pages.
func SnapshotFile(ctx context.Context, source, destination string) (err error) {
	info, err := os.Stat(source)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("source must be an existing regular SQLite file")
	}
	path, err := filepath.Abs(source)
	if err != nil {
		return err
	}
	dsn := url.URL{Scheme: "file", Path: filepath.ToSlash(path)}
	query := dsn.Query()
	query.Set("mode", "ro")
	query.Add("_pragma", "foreign_keys(1)")
	query.Add("_pragma", "busy_timeout(5000)")
	dsn.RawQuery = query.Encode()
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if err = ValidateSnapshot(ctx, db); err != nil {
		return err
	}
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err = output.Close(); err != nil {
		_ = os.Remove(destination)
		return err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(destination)
		}
	}() // only the file exclusively created above
	_, err = db.ExecContext(ctx, "VACUUM main INTO ?", destination)
	if err != nil {
		return err
	}
	outputPath, err := filepath.Abs(destination)
	if err != nil {
		return err
	}
	outputDSN := url.URL{Scheme: "file", Path: filepath.ToSlash(outputPath), RawQuery: "mode=ro"}
	check, err := sql.Open("sqlite", outputDSN.String())
	if err != nil {
		return err
	}
	check.SetMaxOpenConns(1)
	err = ValidateSnapshot(ctx, check)
	closeCheckErr := check.Close()
	if err != nil {
		return err
	}
	if closeCheckErr != nil {
		return closeCheckErr
	}
	file, err := os.OpenFile(destination, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	err = file.Sync()
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return nil
}

func ValidateSnapshot(ctx context.Context, db *sql.DB) error {
	count, err := checkMigrations(ctx, db)
	if err != nil {
		return err
	}
	if count != len(migrationNames) {
		return errors.New("snapshot schema is not current")
	}
	var result string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return errors.New("snapshot integrity failed")
	}
	rows, err := db.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		return errors.New("snapshot foreign keys failed")
	}
	return rows.Err()
}
