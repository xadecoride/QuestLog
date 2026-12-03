CREATE TABLE devices (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '', last_seen_at TEXT NOT NULL,
    last_ack_cursor INTEGER NOT NULL DEFAULT 0 CHECK(last_ack_cursor >= 0),
    PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE sync_heads (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id),
    current_revision INTEGER NOT NULL DEFAULT 0 CHECK(current_revision >= 0),
    minimum_cursor INTEGER NOT NULL DEFAULT 0 CHECK(minimum_cursor BETWEEN 0 AND current_revision)
) STRICT;
INSERT INTO sync_heads(workspace_id) SELECT workspace_id FROM workspaces;
CREATE TABLE sync_changes (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
    revision INTEGER NOT NULL CHECK(revision > 0), changes_json TEXT NOT NULL CHECK(json_valid(changes_json)),
    created_at TEXT NOT NULL, PRIMARY KEY(workspace_id, revision)
) STRICT;
CREATE TABLE mutation_receipts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), mutation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL CHECK(length(request_hash) = 64), result_json TEXT NOT NULL CHECK(json_valid(result_json)),
    committed_revision INTEGER NOT NULL CHECK(committed_revision >= 0), created_at TEXT NOT NULL,
    PRIMARY KEY(workspace_id, mutation_id)
) STRICT;
CREATE TABLE entity_field_stamps (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL, field_group TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
    wall_time_ms INTEGER NOT NULL CHECK(wall_time_ms >= 0), logical_counter INTEGER NOT NULL CHECK(logical_counter >= 0),
    device_id TEXT NOT NULL, mutation_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id, entity_type, entity_id, field_group)
) STRICT;
-- Composite FKs remain enforced. The semantic command checks final placement/tree
-- under BEGIN IMMEDIATE; old row triggers cannot represent an atomic subtree move.
DROP TRIGGER tasks_parent_insert;
DROP TRIGGER tasks_parent_update;
