CREATE TABLE activity_completions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    subject_type TEXT NOT NULL CHECK(subject_type = 'task'), subject_key TEXT NOT NULL,
    completed_at TEXT NOT NULL, difficulty_snapshot TEXT NOT NULL CHECK(difficulty_snapshot IN ('trivial','easy','medium','hard','epic')),
    priority_snapshot TEXT NOT NULL CHECK(priority_snapshot IN ('low','medium','high','critical')),
    effective_deadline_snapshot TEXT NOT NULL CHECK(json_valid(effective_deadline_snapshot)),
    stat_id_snapshot TEXT CHECK(stat_id_snapshot IS NULL), formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'),
    command_id TEXT NOT NULL, created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,subject_type,subject_key),
    FOREIGN KEY(workspace_id,subject_key) REFERENCES tasks(workspace_id,id)
) STRICT;
CREATE INDEX completions_history ON activity_completions(workspace_id,completed_at,id);
CREATE TRIGGER completions_no_update BEFORE UPDATE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;
CREATE TRIGGER completions_no_delete BEFORE DELETE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;

CREATE TABLE economy_ledger (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    award_key TEXT NOT NULL, event_type TEXT NOT NULL CHECK(event_type = 'completion'), source_id TEXT NOT NULL,
    xp_delta INTEGER NOT NULL CHECK(xp_delta BETWEEN 0 AND 9007199254740991),
    gold_delta INTEGER NOT NULL CHECK(gold_delta BETWEEN 0 AND 9007199254740991),
    stat_id TEXT CHECK(stat_id IS NULL), stat_xp_delta INTEGER NOT NULL CHECK(stat_xp_delta = 0),
    formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'),
    calculation_snapshot TEXT NOT NULL CHECK(json_valid(calculation_snapshot)),
    created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,award_key), UNIQUE(workspace_id,source_id),
    FOREIGN KEY(workspace_id,source_id) REFERENCES activity_completions(workspace_id,id)
) STRICT;
CREATE INDEX ledger_history ON economy_ledger(workspace_id,created_at,id);
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;

CREATE TABLE characters (
    workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT CHECK(deleted_at IS NULL),
    sync_version INTEGER NOT NULL CHECK(sync_version > 0), updated_by_device_id TEXT NOT NULL,
    display_name TEXT NOT NULL CHECK(length(display_name) <= 300),
    xp_total INTEGER NOT NULL CHECK(xp_total BETWEEN 0 AND 9007199254740991),
    gold_balance INTEGER NOT NULL CHECK(gold_balance BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY(workspace_id,id)
) STRICT;
