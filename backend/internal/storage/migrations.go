package storage

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"time"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

var migrationNames = []string{"migrations/001_local_entities.sql", "migrations/002_sync.sql", "migrations/003_economy.sql", "migrations/004_character_stats.sql", "migrations/005_recurrence_habits.sql", "migrations/006_shop_shields.sql"}

// Migrate serializes the whole migration check and apply sequence across processes.
func Migrate(ctx context.Context, db *sql.DB) (err error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	// SQLite table rebuilds require FK-off before BEGIN. This connection is
	// exclusively owned by startup migration; command connections never do this.
	begun, committed := false, false
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var cleanupErr error
		if begun && !committed {
			_, cleanupErr = conn.ExecContext(cleanup, "ROLLBACK")
		}
		if _, restoreErr := conn.ExecContext(cleanup, "PRAGMA foreign_keys=ON"); restoreErr != nil {
			cleanupErr = errors.Join(cleanupErr, restoreErr)
		}
		var enabled int
		if readErr := conn.QueryRowContext(cleanup, "PRAGMA foreign_keys").Scan(&enabled); readErr != nil {
			cleanupErr = errors.Join(cleanupErr, readErr)
		} else if enabled != 1 {
			cleanupErr = errors.Join(cleanupErr, errors.New("migration foreign key restoration failed"))
		}
		if cleanupErr != nil {
			err = errors.Join(err, cleanupErr)
			// Do not return an uncertain transaction/FK mode to the pool.
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
	}()
	if _, err = conn.ExecContext(ctx, "PRAGMA foreign_keys=OFF"); err != nil {
		return err
	}
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	begun = true
	if _, err = conn.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
	) STRICT`); err != nil {
		return err
	}
	count, err := checkMigrations(ctx, conn)
	if err != nil {
		return err
	}
	for i := count; i < len(migrationNames); i++ {
		if i >= 3 && i <= 5 {
			if err = checkRebuildObjects(ctx, conn, i+1); err != nil {
				return err
			}
		}
		data, _ := migrationFiles.ReadFile(migrationNames[i])
		if _, err = conn.ExecContext(ctx, string(data)); err != nil {
			return fmt.Errorf("apply migration %d: %w", i+1, err)
		}
		if _, err = conn.ExecContext(ctx, "INSERT INTO schema_migrations VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", i+1, migrationChecksum(data)); err != nil {
			return err
		}
	}
	if err = checkForeignKeys(ctx, conn); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	committed = err == nil
	return err
}

func checkRebuildObjects(ctx context.Context, db queryer, version int) error {
	allowed := map[string]bool{
		"projects_order": true, "projects_archive": true, "projects_updated": true,
		"tags_title": true, "tags_updated": true,
		"tasks_project": true, "tasks_section": true, "tasks_parent_order": true,
		"tasks_scheduled": true, "tasks_deadline": true, "tasks_updated": true,
		"completions_history": true, "completions_no_update": true, "completions_no_delete": true,
		"ledger_history": true, "ledger_no_update": true, "ledger_no_delete": true,
	}
	tables := "'projects','tags','tasks','activity_completions','economy_ledger'"
	if version == 5 {
		allowed["ledger_stat"] = true
		tables = "'tasks','activity_completions','economy_ledger'"
	} else if version == 6 {
		allowed["ledger_stat"] = true
		allowed["ledger_source"] = true
		allowed["ledger_completion_source"] = true
		allowed["habit_logs_history"] = true
		allowed["habit_logs_no_update"] = true
		allowed["habit_logs_no_delete"] = true
		tables = "'economy_ledger','habit_logs'"
	} else if version != 4 {
		return errors.New("unsupported migration rebuild")
	}
	rows, err := db.QueryContext(ctx, `SELECT name FROM sqlite_master
		WHERE tbl_name IN (`+tables+`)
		AND type IN ('index','trigger') AND name NOT GLOB 'sqlite_autoindex_*'`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		if !allowed[name] {
			return errors.New("unsupported object on migration rebuild table")
		}
	}
	return rows.Err()
}

func checkForeignKeys(ctx context.Context, db queryer) error {
	rows, err := db.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		return errors.New("migration foreign key violation")
	}
	return rows.Err()
}

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func checkMigrations(ctx context.Context, db queryer) (int, error) {
	rows, err := db.QueryContext(ctx, "SELECT version, checksum FROM schema_migrations ORDER BY version")
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var version int
		var checksum string
		if err := rows.Scan(&version, &checksum); err != nil {
			return 0, err
		}
		if version != count+1 || version > len(migrationNames) {
			return 0, errors.New("unsupported migration version")
		}
		data, _ := migrationFiles.ReadFile(migrationNames[count])
		if checksum != migrationChecksum(data) {
			return 0, errors.New("migration checksum mismatch")
		}
		count++
	}
	return count, rows.Err()
}

func migrationChecksum(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
