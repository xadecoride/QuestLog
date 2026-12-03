package storage

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"time"

	"questlog/backend/internal/auth"
)

var ErrUnauthorized = errors.New("UNAUTHORIZED")

type WorkspaceStore struct{ DB *sql.DB }

func (s WorkspaceStore) Bootstrap(ctx context.Context, identity auth.Identity) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "INSERT INTO workspaces(workspace_id, auth_hash, created_at) VALUES (?, ?, ?) ON CONFLICT(workspace_id) DO NOTHING", identity.WorkspaceID, identity.Verifier[:], time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		return err
	}
	var stored []byte
	if err = tx.QueryRowContext(ctx, "SELECT auth_hash FROM workspaces WHERE workspace_id = ?", identity.WorkspaceID).Scan(&stored); err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(stored, identity.Verifier[:]) != 1 {
		return ErrUnauthorized
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO sync_heads(workspace_id) VALUES(?) ON CONFLICT DO NOTHING", identity.WorkspaceID); err != nil {
		return err
	}
	return tx.Commit()
}
